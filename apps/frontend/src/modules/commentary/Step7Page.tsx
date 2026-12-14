import { useEffect, useMemo, useRef, useState } from 'react';
import {
  App,
  Card,
  Button,
  Space,
  Select,
  Slider,
  Input,
  Typography,
  Tag,
  Empty,
  Alert,
  Spin,
} from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectAdVideos,
  setStep7Config,
  setStep7Output,
  setAdVideos,
} from '../../store/commentarySlice.js';
import { buildStep7AdPrompt } from './step1Prompts.js';
import { extractJsonFromLlmText } from '../../types/script.js';
import { streamChatCompletion } from './commentaryUtils.js';
import { resolveModelChatEndpoint } from '../../utils/modelChatEndpoint.js';
import { selectModelConfig } from '../../store/modelConfigSlice.js';
import { resolveEffectiveCommentaryModel } from './modelSlots.js';
import { PreviewVideo } from './PreviewVideo.js';

const { Text } = Typography;

/** 解析 LLM 返回的插入时间点为秒；无法解析时抛错而不是静默回退 0 */
function parseInsertionSec(raw: unknown): number {
  // 数字一律按秒处理
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const t = raw.trim();
    // 兼容 mm:ss / mm:ss,ms 格式
    const mmss = t.match(/^(\d{1,3}):(\d{1,2})(?:[:,.](\d{1,3}))?$/);
    if (mmss) {
      return (
        parseInt(mmss[1], 10) * 60 +
        parseInt(mmss[2], 10) +
        (mmss[3] ? parseInt(mmss[3].padEnd(3, '0'), 10) / 1000 : 0)
      );
    }
    // 纯数字字符串按秒处理
    if (/^\d+(?:\.\d+)?$/.test(t)) return parseFloat(t);
    throw new Error(`无法解析 LLM 返回的插入时间点：${t}`);
  }
  throw new Error('LLM 未返回有效的插入时间点（insertion_timestamp_sec）');
}

export function Step7Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const adVideos = useSelector(selectAdVideos);
  const modelConfig = useSelector(selectModelConfig);
  const [analyzing, setAnalyzing] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [composing, setComposing] = useState(false);
  const [duration, setDuration] = useState(0);
  const [durationReady, setDurationReady] = useState(false);
  const [adsLoading, setAdsLoading] = useState(true);
  // 语音设置中的默认音色（仅回显；语音设置结构没有可选音色列表，不提供选择）
  const [settingsVoice, setSettingsVoice] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // 上次合成广告语音时的参数快照，用于检测「文案改了但语音是旧的」
  const lastVoiceRef = useRef<{ text: string; speed: number; voiceId: string } | null>(null);
  const { message } = App.useApp();

  const config = c.step7Configs['1'] || {
    insertionTimeSec: 0,
    direction: '',
    bridgeText: '',
    adText: '',
    ttsSpeed: 1,
    voiceId: '',
  };
  const input = c.step6Outputs['1'];
  const output = c.step7Outputs['1'];

  useEffect(() => {
    setAdsLoading(true);
    window.viewPoint.adVideosList().then((res) => {
      dispatch(setAdVideos(res.items || []));
    }).catch((err) => {
      message.error(`广告视频列表加载失败：${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => {
      setAdsLoading(false);
    });
  }, [dispatch]);

  // 读取语音设置中的默认音色用于回显
  useEffect(() => {
    window.viewPoint.getVoiceConfig().then((cfg) => {
      setSettingsVoice(cfg?.synthesis?.voice || '');
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!input?.outputPath) return;
    setDurationReady(false);
    window.viewPoint.getMediaDurationSeconds(input.outputPath).then((r) => {
      setDuration(r.durationSeconds || 0);
      setDurationReady(true);
    }).catch((err) => {
      message.error(`无法读取成片时长：${err instanceof Error ? err.message : String(err)}`);
    });
  }, [input?.outputPath]);

  useEffect(() => {
    if (!adVideos.length) return;
    if (!config.direction || !adVideos.find((a) => a.id === config.direction)) {
      dispatch(setStep7Config({ partNumber: 1, patch: { direction: adVideos[0].id } }));
    }
  }, [adVideos, config.direction, dispatch]);

  // 插入点变化时视频 seek 跟随（拖动 Slider 或 LLM 回填都会触发）
  useEffect(() => {
    const v = videoRef.current;
    if (v && v.paused) v.currentTime = config.insertionTimeSec;
  }, [config.insertionTimeSec]);

  // 文案/语速/音色变化会使已合成的广告语音作废：一并清空，避免用到旧语音
  const patch = (p: Partial<typeof config>) => {
    const finalPatch = { ...p };
    if ('bridgeText' in p || 'adText' in p || 'ttsSpeed' in p || 'voiceId' in p) {
      finalPatch.adVoicePath = undefined;
      finalPatch.adVoiceUrl = undefined;
      finalPatch.adVoiceDurationSec = undefined;
    }
    dispatch(setStep7Config({ partNumber: 1, patch: finalPatch }));
  };

  const adPathMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of adVideos) m.set(a.id, a.filePath);
    return m;
  }, [adVideos]);

  if (adsLoading) {
    return (
      <Card title="嵌入广告">
        <Spin />
      </Card>
    );
  }

  if (!adVideos.length) {
    return (
      <Card title="嵌入广告">
        <Empty description="暂无广告视频，请先在设置页面添加广告视频" />
      </Card>
    );
  }

  const analyze = async () => {
    if (!input?.outputPath) {
      message.error('请先完成第六步');
      return;
    }
    if (!durationReady) {
      message.warning('成片时长尚未加载完成，请稍候再试');
      return;
    }
    setAnalyzing(true);
    try {
      patch({
        bridgeText: '',
        adText: '',
        adVoicePath: undefined,
        adVoiceUrl: undefined,
        adVoiceDurationSec: undefined,
        llmTargetBusiness: undefined,
        llmTriggerSentence: undefined,
        llmRationale: undefined,
      });
      // 上传前先压缩（复用 Step1 管线），避免直传数百 MB 成片
      let uploadPath = input.outputPath;
      if (c.compressForUploadEnabled) {
        const dims: Record<string, { w: number; h: number }> = {
          '1080p': { w: 1920, h: 1080 },
          '720p': { w: 1280, h: 720 },
          '540p': { w: 960, h: 540 },
          '360p': { w: 640, h: 360 },
        };
        const d = dims[c.compressResolutionKey] || dims['360p'];
        const compressed = await window.viewPoint.compressVideoForUpload({
          inputPath: input.outputPath,
          width: d.w,
          height: d.h,
          fps: c.compressFps,
          bitrateKbps: c.compressBitrateKbps,
        });
        uploadPath = compressed.outputPath;
      }
      const up = await window.viewPoint.uploadCommentaryMedia(uploadPath);
      if (!up.url) throw new Error(up.error || '成片上传失败');
      patch({ llmSourceVideoHttpUrl: up.url });

      const modelRef = resolveEffectiveCommentaryModel(
        'step7AdModel',
        c.llmModels,
        modelConfig.analysisModels,
      );
      const ep = resolveModelChatEndpoint(modelRef, modelConfig);
      if (!ep?.apiKey) throw new Error('未配置第七步广告模型（可在解说 Step1 或设置 → 分析模型中配置）');

      const prompt = buildStep7AdPrompt(adVideos.map((a) => ({ name: a.name, description: a.description })));
      const srtBlock = c.step1SrtText?.trim()
        ? `\n\nASR/字幕文稿（请结合时间戳定位插入点）：\n${c.step1SrtText.trim().slice(0, 12000)}`
        : '';
      const { text } = await streamChatCompletion({
        apiBase: ep.apiBase,
        apiKey: ep.apiKey,
        model: ep.modelName,
        maxTokens: 2000,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'video_url', video_url: { url: up.url } },
              { type: 'text', text: prompt + srtBlock },
            ],
          },
        ],
      });
      const parsed = JSON.parse(extractJsonFromLlmText(text));
      const clip = parsed?.clip_data || parsed?.clipData || {};
      const logic = parsed?.insertion_logic || parsed?.insertionLogic || {};
      const ts =
        clip.insertion_timestamp_sec ??
        clip.insertionTimestampSec ??
        clip.insertion_timestamp_ms ??
        clip.insertionTimestampMs;
      const parsedSec = parseInsertionSec(ts);
      const cap = Math.max(0.1, duration - 0.05);
      const insertion = Math.min(Math.max(0, parsedSec), cap);
      const targetName = String(logic.target_ad_video_id || logic.targetAdVideoId || '').trim();
      // 广告匹配双保险（对齐 resolveAdVideoFromTarget）：先按 id 精确匹配，再按名称（精确 → 忽略大小写 → 模糊包含）
      const matched =
        (targetName && adVideos.find((a) => a.id === targetName)) ||
        adVideos.find((a) => a.name === targetName) ||
        adVideos.find((a) => a.name.toLowerCase() === targetName.toLowerCase()) ||
        (targetName &&
          adVideos.find((a) =>
            a.name.toLowerCase().includes(targetName.toLowerCase()) ||
            targetName.toLowerCase().includes(a.name.toLowerCase()) ||
            a.id.toLowerCase().includes(targetName.toLowerCase()),
          )) ||
        adVideos[0];
      patch({
        insertionTimeSec: insertion,
        direction: matched.id,
        bridgeText: String(clip.ad_transition_script || clip.adTransitionScript || ''),
        adText: String(clip.ad_core_script || clip.adCoreScript || ''),
        llmTargetBusiness: targetName,
        llmTriggerSentence: String(logic.trigger_sentence || logic.triggerSentence || ''),
        llmRationale: String(logic.rationale || ''),
      });
      message.success(`LLM 分析完成：插入点 ${insertion.toFixed(2)}s，已回填可编辑参数，请确认`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnalyzing(false);
    }
  };

  const synthesizeAdVoice = async () => {
    const bridge = config.bridgeText.trim();
    const ad = config.adText.trim();
    if (!bridge || !ad) throw new Error('请先补全过渡话术和核心广告词');
    setSynthesizing(true);
    try {
      const res = await window.viewPoint.generateVoice({
        preparedId: c.preparedId || 'step7',
        partNumber: 1,
        segmentIndex: 700001,
        text: `${bridge}\n${ad}`,
        voiceId: config.voiceId,
        speed: config.ttsSpeed,
      });
      const dur = await window.viewPoint.getMediaDurationSeconds(res.outputPath);
      // URL 拼版本参数做缓存破坏，避免 audio 播放旧缓存
      const version = Date.now();
      patch({
        adVoicePath: res.outputPath,
        adVoiceUrl: `${res.audioUrl}${res.audioUrl.includes('?') ? '&' : '?'}v=${version}`,
        adVoiceDurationSec: dur.durationSeconds || 0,
      });
      lastVoiceRef.current = { text: `${bridge}\n${ad}`, speed: config.ttsSpeed, voiceId: config.voiceId };
      return res;
    } finally {
      setSynthesizing(false);
    }
  };

  const compose = async () => {
    if (!input?.outputPath) {
      message.error('请先完成第六步');
      return;
    }
    const adPath = adPathMap.get(config.direction);
    if (!adPath) {
      message.error('请选择广告视频');
      return;
    }
    // 双保险：若文案/参数与上次合成时不一致，要求先重新合成语音
    if (config.adVoicePath && lastVoiceRef.current) {
      const cur = `${config.bridgeText.trim()}\n${config.adText.trim()}`;
      const snap = lastVoiceRef.current;
      if (snap.text !== cur || snap.speed !== config.ttsSpeed || snap.voiceId !== config.voiceId) {
        message.warning('广告文案或语音参数已变更，请先重新合成广告朗读音频');
        return;
      }
    }
    setComposing(true);
    try {
      let adAudioPath = config.adVoicePath;
      if (!adAudioPath) {
        message.loading({ content: '未检测到广告语音，正在先合成…', key: 'vp-step7-tts' });
        await synthesizeAdVoice();
        const latest = (await import('../../store/index.js')).store.getState().commentary.step7Configs['1'];
        adAudioPath = latest?.adVoicePath;
        message.success({ content: '广告语音合成完成', key: 'vp-step7-tts' });
      }
      if (!adAudioPath) throw new Error('广告语音合成失败');
      const res = await window.viewPoint.composeAdVideo({
        inputPath: input.outputPath,
        adVideoPath: adPath,
        adAudioPath,
        insertionTimeSec: config.insertionTimeSec,
        videoBitrateKbps: c.composeAudioSettings.finalVideoBitrateKbps,
      });
      dispatch(setStep7Output({ partNumber: 1, outputPath: res.outputPath, finalUrl: res.finalUrl }));
      message.success('第七步合成完成');
    } catch (err) {
      message.destroy('vp-step7-tts');
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setComposing(false);
    }
  };

  return (
    <Card
      title="嵌入广告"
      extra={
        <Space>
          <Button loading={analyzing} disabled={!input?.outputPath || !durationReady} onClick={analyze}>
            调用 LLM 分析插入点
          </Button>
          <Button
            type="primary"
            loading={composing || synthesizing}
            disabled={!input?.outputPath || !config.bridgeText.trim() || !config.adText.trim()}
            onClick={compose}
          >
            合成第七步成品
          </Button>
          <Button
            disabled={!output?.outputPath}
            onClick={async () => {
              if (!output) return;
              try {
                const res = await window.viewPoint.exportPartVideo({
                  outputPath: output.outputPath,
                  defaultFileName: 'part_1_ad.mp4',
                });
                if (!res.canceled) message.success(res.outputPath ? `已导出：${res.outputPath}` : '已导出');
              } catch (err) {
                message.error(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            导出
          </Button>
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        {input?.outputPath ? (
          <Alert type="success" showIcon message="已就绪（来自第六步）" />
        ) : (
          <Alert type="error" showIcon message="请先完成第六步合成" />
        )}

        {config.llmSourceVideoHttpUrl ? (
          <div style={{ width: '100%' }}>
            <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
              LLM 分析用的视频上传链接
            </Text>
            <Space.Compact style={{ width: '100%' }}>
              <Input
                readOnly
                value={config.llmSourceVideoHttpUrl}
                style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
              />
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(config.llmSourceVideoHttpUrl || '');
                    message.success('已复制链接');
                  } catch {
                    message.error('复制失败');
                  }
                }}
              >
                复制
              </Button>
            </Space.Compact>
          </div>
        ) : null}

        <Space size={24} align="start" wrap>
          <div style={{ width: 320 }}>
            {input?.finalUrl ? (
              <PreviewVideo
                videoRef={videoRef}
                src={input.finalUrl}
                height={480}
                onLoadedMetadata={(e) => {
                  e.currentTarget.currentTime = config.insertionTimeSec;
                  e.currentTarget.pause();
                }}
              />
            ) : (
              <div style={{ width: 320, height: 200, background: '#111', borderRadius: 8 }} />
            )}
            <Slider
              min={0}
              max={Math.max(0.1, duration)}
              step={0.01}
              value={config.insertionTimeSec}
              onChange={(v) => patch({ insertionTimeSec: v })}
            />
            <Text type="secondary">插入时间点：{config.insertionTimeSec.toFixed(2)}s / {duration.toFixed(2)}s</Text>
          </div>

          <Space direction="vertical" style={{ minWidth: 360 }} size={12}>
            <Space>
              <Text>广告视频</Text>
              <Select
                style={{ width: 240 }}
                value={config.direction}
                options={adVideos.map((a) => ({ label: a.name, value: a.id }))}
                onChange={(v) => patch({ direction: v })}
              />
            </Space>
            <Input.TextArea
              rows={2}
              placeholder="过渡话术"
              value={config.bridgeText}
              onChange={(e) => patch({ bridgeText: e.target.value })}
            />
            <Input.TextArea
              rows={2}
              placeholder="核心广告词"
              value={config.adText}
              onChange={(e) => patch({ adText: e.target.value })}
            />
            <Text type="secondary">
              使用语音设置中的音色：{config.voiceId || settingsVoice || '未配置（请在设置页配置语音合成）'}
            </Text>
            <Space>
              <Text>朗读语速</Text>
              <Slider style={{ width: 140 }} min={0.5} max={2} step={0.1} value={config.ttsSpeed} onChange={(v) => patch({ ttsSpeed: v })} />
              <Button size="small" loading={synthesizing} onClick={() => synthesizeAdVoice().catch((e) => message.error(e.message))}>
                合成广告朗读音频
              </Button>
            </Space>
            {config.adVoiceDurationSec ? (
              <Text type="secondary">当前音频时长：{config.adVoiceDurationSec.toFixed(2)}s</Text>
            ) : null}
            {config.adVoiceUrl ? <audio controls src={config.adVoiceUrl} style={{ width: '100%' }} /> : null}
            {config.llmTargetBusiness || config.llmRationale ? (
              <Card size="small" title="LLM 分析摘要">
                <Space direction="vertical">
                  <Tag color="blue">素材：{config.llmTargetBusiness}</Tag>
                  <Text type="secondary">插入点前一句：{config.llmTriggerSentence}</Text>
                  <Text type="secondary">理由：{config.llmRationale}</Text>
                </Space>
              </Card>
            ) : null}
          </Space>
        </Space>

        {output?.finalUrl ? (
          <PreviewVideo src={output.finalUrl} height={360} />
        ) : null}
      </Space>
    </Card>
  );
}
