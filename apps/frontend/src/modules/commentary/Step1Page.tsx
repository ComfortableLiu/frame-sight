import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  App,
  Card,
  Button,
  Space,
  Typography,
  Select,
  InputNumber,
  Switch,
  Progress,
  Spin,
  Alert,
  Slider,
  Input,
} from 'antd';
import { UploadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  setLocalVideo,
  setPreparedSource,
  setCommentaryParams,
  setCompressSettings,
  setLlmModel,
  setVoiceSettings,
  setQuickGenerate,
  setCurrentStep,
  upsertSegment,
  patchSegment,
  upsertVoice,
  setFinalPart,
} from '../../store/commentarySlice.js';
import { selectModelConfig, selectModelConfigLoaded, setModelConfig } from '../../store/modelConfigSlice.js';
import { store } from '../../store/index.js';
import { selectAgentChatModelId } from '../../store/flowSlice.js';
import { registerVideoForAnalysis } from '../../agent/analysisService.js';
import { isAnalysisUsable, selectUsableAnalysisRecords } from '../../store/analysisSlice.js';
import { useRouter } from '../router/Router.js';
import { generateCommentaryScript, COMPRESS_RESOLUTION_DIMS, type Step1StageEvent } from './commentaryUtils.js';
import { Step1ProgressModal, type Step1StageView } from './Step1ProgressModal.js';
import { VideoSourceModal } from '../pages/VideoSourceModal.js';
import { PreviewVideo } from './PreviewVideo.js';
import {
  COMMENTARY_MODEL_SLOTS,
  buildCapabilityFilteredOptions,
  resolveEffectiveCommentaryModel,
} from './modelSlots.js';
import { getPartSegmentEntries, normalizeSegmentComposeKind, segmentKey, voiceKey, getSegmentTimeRange } from '../../types/script.js';
import { runWithConcurrency } from './commentaryUtils.js';

const { Text, Paragraph } = Typography;

const isCancelError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err);
  return /cancel|abort/i.test(msg);
};

function ModelSlotSelect({
  slot,
  value,
  modelConfig,
  modelConfigLoaded,
  disabled,
  onChange,
}: {
  slot: (typeof COMMENTARY_MODEL_SLOTS)[number];
  value: string;
  modelConfig: ReturnType<typeof selectModelConfig>;
  modelConfigLoaded: boolean;
  disabled?: boolean;
  onChange: (v: string) => void;
}): JSX.Element {
  const options = useMemo(
    () => buildCapabilityFilteredOptions(modelConfig, slot.inputCapability),
    [modelConfig, slot.inputCapability],
  );
  const effectiveModel = value
    ? value
    : resolveEffectiveCommentaryModel(slot.key, {}, modelConfig.analysisModels);
  const source = value
    ? '解说页指定'
    : modelConfig.analysisModels?.[slot.analysisFallback || 'text']
      ? `跟随设置 · 分析模型.${slot.analysisFallback}`
      : '未配置';

  return (
    <Space style={{ width: '100%' }} align="center" wrap>
      <Text style={{ width: 100 }} strong>
        {slot.label}
      </Text>
      <Select
        allowClear
        showSearch
        disabled={disabled}
        style={{ minWidth: 320 }}
        placeholder={
          !modelConfigLoaded
            ? '加载中…'
            : effectiveModel
              ? `默认：${effectiveModel}`
              : options.length
                ? '选择模型（留空则用分析模型设置）'
                : '暂无匹配模型，请在设置中配置能力'
        }
        notFoundContent={
          modelConfigLoaded && !options.length
            ? '无可用模型：请在设置 → 模型配置勾选模型，并在分析模型中标注能力'
            : undefined
        }
        options={options}
        value={value || undefined}
        onChange={(v) => onChange(v || '')}
      />
      <Text type="secondary" style={{ fontSize: 12 }}>
        {slot.hint} · 生效：{effectiveModel || '未配置'} · {source}
      </Text>
      {value ? (
        <Button size="small" type="link" disabled={disabled} onClick={() => onChange('')}>
          恢复默认
        </Button>
      ) : null}
    </Space>
  );
}

export function Step1Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const videoRecords = useSelector(selectUsableAnalysisRecords);
  const agentChatModelId = useSelector(selectAgentChatModelId);
  const { push: pushRoute } = useRouter();
  const modelConfig = useSelector(selectModelConfig);
  const modelConfigLoaded = useSelector(selectModelConfigLoaded);
  const [preparing, setPreparing] = useState(false);
  const [genLoading, setGenLoading] = useState(false);
  const [abortRef] = useState<{ current: AbortController | null }>({ current: null });
  // 生成过程透明化：阶段状态 + 弹窗开关
  const [stageViews, setStageViews] = useState<Step1StageView[]>([]);
  const [progressOpen, setProgressOpen] = useState(false);
  const [videoSourceOpen, setVideoSourceOpen] = useState(false);
  // LLM token 累计用量（脚本生成期间展示）
  const [tokenUsed, setTokenUsed] = useState(0);
  // 原片探测结果：用于压缩档位的上限钳制
  const [originalQuality, setOriginalQuality] = useState<{
    fps: number;
    bitrateKbps: number;
    width: number;
    height: number;
  } | null>(null);
  // 视频会话序号：换视频后丢弃迟到的探测结果
  const videoSessionRef = useRef(0);
  const { message } = App.useApp();
  const busy = genLoading || c.isGeneratingScript || c.quickGenerateRunning;

  // 换视频：压缩档位重置为默认（360p/30fps/900kbps），并清空探测结果
  useEffect(() => {
    videoSessionRef.current += 1;
    setOriginalQuality(null);
    if (!c.localVideoPath) return;
    dispatch(
      setCompressSettings({
        compressForUploadEnabled: true,
        compressResolutionKey: '360p',
        compressFps: 30,
        compressBitrateKbps: 900,
      }),
    );
  }, [c.localVideoPath, dispatch]);

  // 选视频后探测原片 fps/码率/分辨率，作为压缩档位上限
  useEffect(() => {
    if (!c.localVideoPath) return;
    const sessionId = videoSessionRef.current;
    window.viewPoint
      .probeSourcePreview({ filePath: c.localVideoPath })
      .then((q) => {
        if (sessionId !== videoSessionRef.current) return;
        if (!q || q.error) {
          setOriginalQuality(null);
          return;
        }
        const fps = Number(q.fps);
        const bitrateKbps = Number(q.bitrateKbps);
        const width = Number(q.width);
        const height = Number(q.height);
        setOriginalQuality({
          fps: Number.isFinite(fps) && fps > 0 ? fps : 30,
          bitrateKbps: Number.isFinite(bitrateKbps) && bitrateKbps > 0 ? bitrateKbps : 2000,
          width: Number.isFinite(width) && width > 0 ? width : 0,
          height: Number.isFinite(height) && height > 0 ? height : 0,
        });
      })
      .catch(() => {
        if (sessionId === videoSessionRef.current) setOriginalQuality(null);
      });
  }, [c.localVideoPath]);

  // 压缩档位钳制：超过原片分辨率/帧率/码率的档位不可用
  const maxFpsAllowed = originalQuality ? Math.max(1, Math.floor(originalQuality.fps)) : 60;
  const maxBitrateAllowed = originalQuality ? Math.max(100, Math.floor(originalQuality.bitrateKbps)) : 20000;
  const allowedResolutionKeys = useMemo(() => {
    const keys = ['1080p', '720p', '540p', '360p'] as const;
    if (!originalQuality || !(originalQuality.width > 0) || !(originalQuality.height > 0)) return [...keys];
    const { width: w, height: h } = originalQuality;
    const filtered = keys.filter((k) => COMPRESS_RESOLUTION_DIMS[k].w <= w && COMPRESS_RESOLUTION_DIMS[k].h <= h);
    return filtered.length ? [...filtered] : ['360p'];
  }, [originalQuality]);

  // 当前档位被钳出允许集合时，回退到「最大且不超过原片」的档位（列表按分辨率降序，取首个）
  useEffect(() => {
    if (allowedResolutionKeys.includes(c.compressResolutionKey)) return;
    const next = allowedResolutionKeys[0] as '360p';
    dispatch(setCompressSettings({ compressResolutionKey: next }));
  }, [allowedResolutionKeys, c.compressResolutionKey, dispatch]);

  // 帧率/码率超出原片上限时自动钳制
  useEffect(() => {
    const nextFps = Math.min(Math.max(1, c.compressFps), maxFpsAllowed);
    const nextBitrate = Math.min(Math.max(100, c.compressBitrateKbps), maxBitrateAllowed);
    if (nextFps !== c.compressFps || nextBitrate !== c.compressBitrateKbps) {
      dispatch(setCompressSettings({ compressFps: nextFps, compressBitrateKbps: nextBitrate }));
    }
  }, [maxFpsAllowed, maxBitrateAllowed, c.compressFps, c.compressBitrateKbps, dispatch]);

  // 阶段事件归并：同阶段更新状态/消息/耗时，产物名累积去重
  const handleStageEvent = useCallback((e: Step1StageEvent) => {
    setStageViews((prev) => {
      const now = Date.now();
      const mergeArtifacts = (old: string[], name?: string) =>
        name && !old.includes(name) ? [...old, name] : old;
      const idx = prev.findIndex((s) => s.stage === e.stage);
      if (idx === -1) {
        return [
          ...prev,
          {
            stage: e.stage,
            status: e.status,
            message: e.message,
            artifactNames: mergeArtifacts([], e.artifactName),
            startedAt: e.status === 'running' ? now : undefined,
            durationMs: e.status === 'running' ? undefined : 0,
          },
        ];
      }
      const cur = prev[idx];
      const next = prev.slice();
      next[idx] = {
        ...cur,
        status: e.status,
        message: e.message ?? cur.message,
        artifactNames: mergeArtifacts(cur.artifactNames, e.artifactName),
        startedAt: cur.startedAt ?? (e.status === 'running' ? now : undefined),
        durationMs: e.status === 'running' ? cur.durationMs : now - (cur.startedAt ?? now),
      };
      return next;
    });
  }, []);

  // 组件卸载时取消进行中的生成
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, [abortRef]);

  // 若布局未加载成功，本页再兜底拉取一次
  useEffect(() => {
    if (modelConfigLoaded) return;
    let cancelled = false;
    (async () => {
      try {
        const config = await window.viewPoint.getModelConfig();
        if (!cancelled && config?.platforms) dispatch(setModelConfig(config));
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [modelConfigLoaded, dispatch]);

  const ensurePrepared = useCallback(async () => {
    if (!c.localVideoPath) throw new Error('请先选择视频');
    if (c.preparedId && c.inputPath) {
      // 复用前校验转码产物仍在磁盘上（用户可能清理过输出目录）
      try {
        const st = await window.viewPoint.statFile(c.inputPath);
        if (st?.exists) return c;
      } catch {
        // 校验失败按失效处理，走重新 prepare
      }
    }
    setPreparing(true);
    const TRANSCODE_HINT_KEY = 'vp-prepare-transcode';
    try {
      // prepare 前探测：非 mp4 / 需要转码时提前给出提示，避免长时间无反馈
      try {
        const probe = await window.viewPoint.probeSourcePreview({ filePath: c.localVideoPath });
        if (probe && !probe.error && (probe.needTranscode || probe.needsTranscode)) {
          message.loading({ content: '正在转码预览视频，请稍候…', key: TRANSCODE_HINT_KEY, duration: 0 });
        }
      } catch {
        // 探测失败不阻断，prepareSourceEx 会给出最终错误
      }
      try {
        const res = await window.viewPoint.prepareSourceEx({ filePath: c.localVideoPath });
        if (res.error || !res.preparedId) throw new Error(res.error || '视频准备失败');
        dispatch(
          setPreparedSource({
            preparedId: res.preparedId,
            inputPath: res.inputPath,
            sourceUrl: res.sourceUrl,
            durationSeconds: res.durationSeconds,
          }),
        );
        return {
          ...c,
          preparedId: res.preparedId,
          inputPath: res.inputPath,
          sourceUrl: res.sourceUrl,
        };
      } finally {
        message.destroy(TRANSCODE_HINT_KEY);
      }
    } finally {
      setPreparing(false);
    }
  }, [c, dispatch, message]);

  const handleOpenVideo = async (filePath: string, durationSeconds?: number | null): Promise<boolean> => {
    const analysisRecord = await registerVideoForAnalysis({
      filePath,
      durationSeconds,
      agentChatModelId,
      modelConfig,
    });
    if (!isAnalysisUsable(analysisRecord.status)) {
      message.info('已加入分析列表，完成后才能用于影视解说');
      pushRoute('analysis');
      return true;
    }
    // 等待校验期间用户可能已改选其它视频，写之前校验路径仍一致
    const cur = store.getState().commentary;
    if (cur.localVideoPath && cur.localVideoPath !== filePath) return false;
    dispatch(setLocalVideo({ localVideoPath: filePath, durationSeconds: analysisRecord.durationSeconds }));
    return true;
  };

  const onPick = async (): Promise<boolean> => {
    const res = await window.viewPoint.pickVideoFile();
    if (res.canceled || !res.filePath) return false;
    const dur = await window.viewPoint.getMediaDurationSeconds(res.filePath).catch(() => ({ durationSeconds: 0 }));
    return handleOpenVideo(res.filePath, dur.durationSeconds || null);
  };

  // 静默预处理
  useEffect(() => {
    if (!c.localVideoPath || c.preparedId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await window.viewPoint.prepareSourceEx({ filePath: c.localVideoPath });
        if (cancelled || res.error || !res.preparedId) return;
        dispatch(
          setPreparedSource({
            preparedId: res.preparedId,
            inputPath: res.inputPath,
            sourceUrl: res.sourceUrl,
            durationSeconds: res.durationSeconds,
          }),
        );
      } catch {
        // silent
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [c.localVideoPath, c.preparedId, dispatch]);

  const runGenerate = async () => {
    if (!c.localVideoPath) {
      message.error('请先选择视频');
      return;
    }
    setGenLoading(true);
    const ac = new AbortController();
    abortRef.current = ac;
    // 开始生成即打开过程详情弹窗
    setStageViews([]);
    setTokenUsed(0);
    setProgressOpen(true);
    try {
      await ensurePrepared();
      await generateCommentaryScript({
        store,
        getState: store.getState,
        modelConfig,
        signal: ac.signal,
        onStageEvent: handleStageEvent,
        onTokenUsage: setTokenUsed,
      });
    } catch (err) {
      if (isCancelError(err)) message.info('已取消');
      else message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setGenLoading(false);
      abortRef.current = null;
    }
  };

  /** 一键生成：脚本 + 裁剪 + 配音 + 合并 + 拼接（各阶段跳过已完成项，支持断点续跑） */
  const runQuick = async () => {
    if (!c.localVideoPath) {
      message.error('请先选择视频');
      return;
    }
    setGenLoading(true);
    const ac = new AbortController();
    abortRef.current = ac;
    dispatch(setQuickGenerate({ running: true, progress: 5 }));
    setTokenUsed(0);
    try {
      await ensurePrepared();
      // 脚本已存在（且 slice 保证换视频/改脚本会级联清空）时直接复用，不打开过程弹窗
      const existing = store.getState().commentary.script;
      if (!Array.isArray(existing) || !existing.length) {
        setStageViews([]);
        setProgressOpen(true);
        await generateCommentaryScript({
          store,
          getState: store.getState,
          modelConfig,
          signal: ac.signal,
          onStageEvent: handleStageEvent,
          onTokenUsage: setTokenUsed,
          options: { suppressAutoAdvance: true },
        });
      }
      dispatch(setQuickGenerate({ running: true, progress: 30 }));
      const st = store.getState().commentary;
      const script = Array.isArray(st.script) ? st.script : [];
      if (!script.length) throw new Error('脚本为空');

      // init segments
      type Job = { partNumber: number; segmentIndex: number; startMs: number; endMs: number; kind: string; voiceover?: string | null };
      const jobs: Job[] = [];
      for (const part of script) {
        const pn = Number(part.part_number);
        getPartSegmentEntries(part).forEach((s, idx) => {
          const kind = normalizeSegmentComposeKind(s.type, s);
          const range = getSegmentTimeRange(s);
          jobs.push({ partNumber: pn, segmentIndex: idx, startMs: range.startMs, endMs: range.endMs, kind, voiceover: s.voiceover });
        });
      }

      // clip（30-55）：跳过已完成的段
      const clipPending = jobs.filter((j) => {
        const seg = st.segments[segmentKey(j.partNumber, j.segmentIndex)];
        return !(seg?.status === 'done' && seg.outputPath);
      });
      let clipDone = 0;
      await runWithConcurrency(clipPending, 4, async (job) => {
        if (ac.signal.aborted) throw new Error('cancelled');
        const res = await window.viewPoint.clipSegmentEx({
          preparedId: st.preparedId,
          partNumber: job.partNumber,
          segmentIndex: job.segmentIndex,
          startMs: job.startMs,
          endMs: job.endMs,
          inputPath: st.inputPath,
        });
        dispatch(
          upsertSegment({
            key: segmentKey(job.partNumber, job.segmentIndex),
            value: {
              partNumber: job.partNumber,
              segmentIndex: job.segmentIndex,
              startMs: job.startMs,
              endMs: job.endMs,
              status: 'done',
              outputPath: res.outputPath,
              segmentUrl: res.segmentUrl,
            },
          }),
        );
        clipDone += 1;
        dispatch(
          setQuickGenerate({
            running: true,
            progress: 30 + Math.round((25 * clipDone) / Math.max(1, clipPending.length)),
          }),
        );
      });
      dispatch(setQuickGenerate({ running: true, progress: 55 }));

      const commentaryJobs = jobs.filter((j) => j.kind === 'commentary' && j.voiceover?.trim());

      // voice（55-75）：跳过 done 且台词未变的
      const voicePending = commentaryJobs.filter((j) => {
        const v = st.voices[voiceKey(j.partNumber, j.segmentIndex)];
        return !(v?.status === 'done' && v.outputPath && v.generatedText === (j.voiceover || ''));
      });
      let voiceDone = 0;
      await runWithConcurrency(voicePending, 4, async (job) => {
        if (ac.signal.aborted) throw new Error('cancelled');
        const voice = await window.viewPoint.generateVoice({
          preparedId: st.preparedId,
          partNumber: job.partNumber,
          segmentIndex: job.segmentIndex,
          text: job.voiceover || '',
          voiceId: st.voiceSettings.voiceId,
          speed: st.voiceSettings.speed,
        });
        const vk = voiceKey(job.partNumber, job.segmentIndex);
        const prev = store.getState().commentary.voices[vk];
        dispatch(
          upsertVoice({
            key: vk,
            value: {
              partNumber: job.partNumber,
              segmentIndex: job.segmentIndex,
              text: job.voiceover || '',
              voiceId: st.voiceSettings.voiceId,
              speed: st.voiceSettings.speed,
              status: 'done',
              outputPath: voice.outputPath,
              audioUrl: voice.audioUrl,
              version: (prev?.version || 0) + 1,
              generatedText: job.voiceover || '',
            },
          }),
        );
        voiceDone += 1;
        dispatch(
          setQuickGenerate({
            running: true,
            progress: 55 + Math.round((20 * voiceDone) / Math.max(1, voicePending.length)),
          }),
        );
      });
      dispatch(setQuickGenerate({ running: true, progress: 75 }));

      // merge + burn（75-90）：跳过合并已完成的
      const mergePending = commentaryJobs.filter((j) => {
        const seg = store.getState().commentary.segments[segmentKey(j.partNumber, j.segmentIndex)];
        return !(seg?.mergedStatus === 'done' && seg.mergedOutputPath);
      });
      let mergeDone = 0;
      await runWithConcurrency(mergePending, 4, async (job) => {
        if (ac.signal.aborted) throw new Error('cancelled');
        const cur = store.getState().commentary;
        const segKey = segmentKey(job.partNumber, job.segmentIndex);
        const seg = cur.segments[segKey];
        const voice = cur.voices[voiceKey(job.partNumber, job.segmentIndex)];
        if (!seg?.outputPath) {
          throw new Error(`Part ${job.partNumber} 第 ${job.segmentIndex + 1} 条缺少裁剪产物，无法合并`);
        }
        if (!voice?.outputPath) {
          throw new Error(`Part ${job.partNumber} 第 ${job.segmentIndex + 1} 条缺少配音产物，无法合并`);
        }
        dispatch(patchSegment({ key: segKey, patch: { mergedStatus: 'merging' }, invalidateDownstream: false }));
        const merged = await window.viewPoint.mergeSegmentWithVoice({
          preparedId: st.preparedId,
          partNumber: job.partNumber,
          segmentIndex: job.segmentIndex,
          segmentPath: seg.outputPath,
          voicePath: voice.outputPath,
          inputPath: st.inputPath,
          startMs: job.startMs,
        });
        const burned = await window.viewPoint.burnSubtitles({
          preparedId: st.preparedId,
          partNumber: job.partNumber,
          segmentIndex: job.segmentIndex,
          mergedVideoPath: merged.outputPath,
          voiceAudioPath: voice.outputPath,
          text: job.voiceover || '',
          ...st.subtitleSettings,
        });
        dispatch(
          patchSegment({
            key: segKey,
            patch: {
              mergedOutputPath: burned.outputPath,
              mergedUrl: burned.url,
              mergedBaseOutputPath: merged.outputPath,
              mergedBaseUrl: merged.outputUrl,
              sourceStartMs: job.startMs,
              sourceEndMs: job.endMs,
              mergedStatus: 'done',
            },
            invalidateDownstream: false,
          }),
        );
        mergeDone += 1;
        dispatch(
          setQuickGenerate({
            running: true,
            progress: 75 + Math.round((15 * mergeDone) / Math.max(1, mergePending.length)),
          }),
        );
      });
      dispatch(setQuickGenerate({ running: true, progress: 90 }));

      // compose 全部 Part（90-100）：主进程合成互斥，必须串行逐个 await
      const partCount = script.length;
      for (let partIdx = 0; partIdx < partCount; partIdx += 1) {
        const part = script[partIdx];
        const pn = Number(part?.part_number || partIdx + 1);
        const st2 = store.getState().commentary;
        const composeItems: Array<{ videoPath: string; type: 'commentary' | 'original_clip'; removeBackgroundAudio?: boolean }> = [];
        const missing: string[] = [];
        getPartSegmentEntries(part).forEach((s, idx) => {
          const kind = normalizeSegmentComposeKind(s.type, s);
          const seg = st2.segments[segmentKey(pn, idx)];
          if (kind === 'commentary') {
            if (seg?.mergedOutputPath) {
              composeItems.push({ videoPath: seg.mergedOutputPath, type: 'commentary' });
            } else {
              missing.push(`Part ${pn} 第 ${idx + 1} 条（解说）`);
            }
          } else if (seg?.outputPath) {
            composeItems.push({
              videoPath: seg.outputPath,
              type: 'original_clip',
              removeBackgroundAudio: seg.removeBackgroundAudio ?? false,
            });
          } else {
            missing.push(`Part ${pn} 第 ${idx + 1} 条（原片）`);
          }
        });

        // 片段缺失说明上游失败，直接中止该 part 的合成
        if (missing.length) {
          throw new Error(`缺少已处理片段，无法合成：${missing.join('、')}（请检查上游裁剪/合并是否成功）`);
        }
        if (!composeItems.length) throw new Error(`Part ${pn} 没有可合成片段`);
        const composePromise = window.viewPoint.composePartVideoEx({
          preparedId: st2.preparedId,
          partNumber: pn,
          segments: composeItems,
          backgroundMusicPath: st2.composeAudioSettings.backgroundMusicPath || undefined,
          backgroundMusicVolume: st2.composeAudioSettings.backgroundMusicVolume,
          originalClipVolume: st2.composeAudioSettings.originalClipVolume,
          forcedAspectRatio: st2.composeAudioSettings.forcedAspectRatio,
          videoBitrateKbps: st2.composeAudioSettings.finalVideoBitrateKbps,
        });
        // 合成进度轮询：600ms 拉取主进程真实进度（对齐 VP:2681-2705）
        let composeSettled = false;
        composePromise.finally(() => {
          composeSettled = true;
        });
        let observedDone = false;
        while (!composeSettled) {
          if (ac.signal.aborted) throw new Error('cancelled');
          try {
            const stp = await window.viewPoint.composeProgressStatus();
            const processed = Number(stp?.processed || 0);
            const total = Number(stp?.total || 0);
            const ratio = total > 0 ? Math.max(0, Math.min(1, processed / total)) : 0;
            // 90-100 区间按 Part 数均分，各 Part 内按真实合成比例推进
            const pct = 90 + Math.round(((partIdx + ratio) / partCount) * 10);
            dispatch(setQuickGenerate({ running: true, progress: Math.min(99, pct) }));
            if (stp?.status === 'done' || stp?.status === 'cancelled' || stp?.status === 'error') {
              observedDone = true;
            }
          } catch {
            // 轮询失败不影响主流程，下一轮继续
          }
          // 已观测到结束态但回调未返回时缩短间隔，继续等待 promise resolve（不超时）
          await new Promise((r) => setTimeout(r, observedDone ? 200 : 600));
        }
        const composed = await composePromise;
        dispatch(setFinalPart({ partNumber: pn, outputPath: composed.outputPath, finalUrl: composed.finalUrl }));
        dispatch(
          setQuickGenerate({
            running: true,
            progress: 90 + Math.round(((partIdx + 1) / partCount) * 10),
          }),
        );
      }
      dispatch(setQuickGenerate({ running: false, progress: 100 }));
      const cur = store.getState().commentary;
      if (cur.currentStep === 1 && cur.flowMode === 'normal') dispatch(setCurrentStep(5));
      message.success('一键生成完成');
    } catch (err) {
      if (isCancelError(err)) message.info('已取消');
      else message.error(err instanceof Error ? err.message : String(err));
      dispatch(setQuickGenerate({ running: false }));
    } finally {
      setGenLoading(false);
      abortRef.current = null;
    }
  };

  const scriptPreview = useMemo(() => {
    if (Array.isArray(c.script)) return JSON.stringify(c.script, null, 2);
    return typeof c.script === 'string' ? c.script : '';
  }, [c.script]);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title="上传影视剧原片"
        extra={
          <Space>
            {busy ? (
              <>
                <Button onClick={() => setProgressOpen(true)}>查看生成详情</Button>
                <Button danger onClick={() => abortRef.current?.abort()}>
                  取消
                </Button>
              </>
            ) : c.preparedId ? (
              <Button onClick={() => setProgressOpen(true)}>查看中间产物</Button>
            ) : null}
            <Button icon={<ThunderboltOutlined />} type="primary" loading={genLoading} disabled={busy && !genLoading} onClick={runQuick}>
              一键生成成片
            </Button>
            <Button loading={genLoading} disabled={busy && !genLoading} onClick={runGenerate}>
              仅生成脚本
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Space wrap>
            <Button icon={<UploadOutlined />} onClick={() => setVideoSourceOpen(true)} loading={preparing} disabled={busy}>
              选择视频文件
            </Button>
            {c.localVideoPath ? (
              <Text type="secondary">
                {c.localVideoPath} · {Math.round(c.localVideoDurationSeconds || 0)}s
              </Text>
            ) : (
              <Text type="secondary">未选择视频</Text>
            )}
          </Space>
          {c.sourceUrl ? <PreviewVideo src={c.sourceUrl} height={360} /> : null}
          {c.quickGenerateRunning ? (
            <Progress percent={c.quickGenerateProgress} status="active" />
          ) : null}
          {c.isGeneratingScript ? (
            <Space>
              <Spin size="small" />
              <Text>{c.scriptGenerateProgress || '生成中…'}</Text>
              {tokenUsed > 0 ? (
                <Text type="secondary">Token 用量：{tokenUsed.toLocaleString()}</Text>
              ) : null}
            </Space>
          ) : null}
          {!c.isGeneratingScript && c.quickGenerateRunning && tokenUsed > 0 ? (
            <Text type="secondary">脚本阶段 Token 用量：{tokenUsed.toLocaleString()}</Text>
          ) : null}
        </Space>
      </Card>

      <Card title="生成参数">
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Space wrap size={16}>
            <span>
              解说:原片{' '}
              <InputNumber
                size="small"
                min={1}
                max={10}
                disabled={busy}
                value={c.commentaryRatioCommentary}
                onChange={(v) => dispatch(setCommentaryParams({ commentaryRatioCommentary: Number(v) || 1 }))}
              />
              :
              <InputNumber
                size="small"
                min={1}
                max={10}
                disabled={busy}
                value={c.commentaryRatioOriginal}
                onChange={(v) => dispatch(setCommentaryParams({ commentaryRatioOriginal: Number(v) || 2 }))}
              />
            </span>
            <span>
              单条解说最长{' '}
              <InputNumber
                size="small"
                min={3}
                max={20}
                disabled={busy}
                value={c.commentaryMaxSeconds}
                onChange={(v) => dispatch(setCommentaryParams({ commentaryMaxSeconds: Number(v) || 7 }))}
              />s
            </span>
            <span>
              上传压缩{' '}
              <Switch
                disabled={busy}
                checked={c.compressForUploadEnabled}
                onChange={(v) => dispatch(setCompressSettings({ compressForUploadEnabled: v }))}
              />
            </span>
            {c.compressForUploadEnabled ? (
              <>
                <Select
                  size="small"
                  style={{ width: 100 }}
                  disabled={busy}
                  value={c.compressResolutionKey}
                  options={['1080p', '720p', '540p', '360p'].map((x) => ({
                    label: allowedResolutionKeys.includes(x) ? x : `${x}（超原片）`,
                    value: x,
                    disabled: !allowedResolutionKeys.includes(x),
                  }))}
                  onChange={(v) => dispatch(setCompressSettings({ compressResolutionKey: v as '360p' }))}
                />
                <span>
                  帧率{' '}
                  <InputNumber
                    size="small"
                    min={1}
                    max={maxFpsAllowed}
                    disabled={busy}
                    value={c.compressFps}
                    onChange={(v) => dispatch(setCompressSettings({ compressFps: Number(v) || 30 }))}
                  />
                  fps
                </span>
                <span>
                  码率{' '}
                  <InputNumber
                    size="small"
                    min={100}
                    max={maxBitrateAllowed}
                    disabled={busy}
                    value={c.compressBitrateKbps}
                    onChange={(v) => dispatch(setCompressSettings({ compressBitrateKbps: Number(v) || 900 }))}
                  />
                  kbps
                </span>
              </>
            ) : null}
            <span>
              配音语速{' '}
              <Slider
                style={{ width: 120, display: 'inline-block', margin: '0 8px' }}
                min={0.5}
                max={2}
                step={0.1}
                disabled={busy}
                value={c.voiceSettings.speed}
                onChange={(v) => dispatch(setVoiceSettings({ speed: v }))}
              />
            </span>
          </Space>

          <Alert
            type="info"
            showIcon
            message="解说专用模型（默认跟随设置 → 分析模型；可在此按步骤覆盖）"
            description={
              <Space direction="vertical" style={{ width: '100%' }}>
                {COMMENTARY_MODEL_SLOTS.map((slot) => (
                  <ModelSlotSelect
                    key={slot.key}
                    slot={slot}
                    value={c.llmModels[slot.key] || ''}
                    modelConfig={modelConfig}
                    modelConfigLoaded={modelConfigLoaded}
                    disabled={busy}
                    onChange={(v) => dispatch(setLlmModel({ key: slot.key, value: v }))}
                  />
                ))}
              </Space>
            }
          />
          <Input.TextArea
            rows={2}
            placeholder="内容范围约束（可选），例如：只截取主线感情戏"
            disabled={busy}
            value={c.mediaContentScope}
            onChange={(e) => dispatch(setCommentaryParams({ mediaContentScope: e.target.value }))}
          />
        </Space>
      </Card>

      {scriptPreview ? (
        <Card title="脚本预览">
          <Paragraph style={{ maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: 12 }}>
            {scriptPreview.slice(0, 20000)}
          </Paragraph>
        </Card>
      ) : null}
      {c.streamingScriptText ? (
        <Card title="流式生成中">
          <Paragraph style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
            {c.streamingScriptText.slice(-4000)}
          </Paragraph>
        </Card>
      ) : null}
      <VideoSourceModal
        open={videoSourceOpen}
        records={videoRecords}
        onCancel={() => setVideoSourceOpen(false)}
        onSelect={(record) => handleOpenVideo(record.filePath)}
        onUpload={onPick}
      />
      <Step1ProgressModal
        open={progressOpen}
        running={busy}
        stages={stageViews}
        streamingText={c.streamingScriptText}
        preparedId={c.preparedId}
        onCancel={() => abortRef.current?.abort()}
        onClose={() => setProgressOpen(false)}
      />
    </Space>
  );
}
