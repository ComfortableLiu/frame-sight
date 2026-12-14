import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Card, Button, Tag, Space, Input, Slider, Select, Empty, Typography } from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectScriptParts,
  upsertVoice,
  patchVoice,
  setVoiceSettings,
  type CommentaryVoiceState,
} from '../../store/commentarySlice.js';
import {
  getPartSegmentEntries,
  normalizeSegmentComposeKind,
  segmentKey,
  voiceKey,
} from '../../types/script.js';
import { store } from '../../store/index.js';
import { runWithConcurrency } from './commentaryUtils.js';
import { PreviewVideo } from './PreviewVideo.js';
import {
  beginTask,
  endTask,
  useRunningTasks,
  voiceTaskKey,
  BATCH_VOICE,
} from './runningTasks.js';

const { Text } = Typography;

/** 语音合成状态 → 中文文案 + 颜色 */
const VOICE_STATUS_MAP: Record<string, { color: string; text: string }> = {
  done: { color: 'green', text: '已合成' },
  generating: { color: 'processing', text: '合成中' },
  error: { color: 'red', text: '失败' },
};

function voiceStatusTag(status: string | undefined): { color: string; text: string } {
  return VOICE_STATUS_MAP[status ?? ''] ?? { color: 'default', text: '未合成' };
}

/** 试听播放器：加载完成与语速变化时同步 playbackRate，实现变速试听 */
function PreviewAudio({ src, speed }: { src: string; speed: number }): JSX.Element {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.playbackRate = speed || 1;
  }, [speed]);
  return (
    <audio
      ref={ref}
      controls
      src={src}
      style={{ width: '100%' }}
      onLoadedMetadata={() => {
        if (ref.current) ref.current.playbackRate = speed || 1;
      }}
    />
  );
}

/** 配音是否已过期：台词被改过，或全局音色/语速与合成时快照不一致 */
export function isVoiceStale(
  v: CommentaryVoiceState | undefined,
  settings: { voiceId: string; speed: number },
): boolean {
  if (!v || v.status !== 'done') return false;
  if (v.generatedText !== undefined && v.text !== v.generatedText) return true;
  // voiceId/speed 是后加的录制字段：旧会话的配音没有记录，不做陈旧误判
  if (v.voiceId != null && v.voiceId !== settings.voiceId) return true;
  if (v.speed != null && v.speed !== settings.speed) return true;
  return false;
}

export function Step3Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const parts = useSelector(selectScriptParts);
  const runningTasks = useRunningTasks();

  const { message } = App.useApp();
  const allLoading = runningTasks.has(BATCH_VOICE);

  // 读取语音设置中的默认音色用于下拉回显；行为不变：仍不传 voiceId，由主进程用设置默认值
  const [defaultVoice, setDefaultVoice] = useState<{ voice: string; provider: string } | null>(null);
  useEffect(() => {
    let alive = true;
    window.viewPoint
      .getVoiceConfig()
      .then((snap) => {
        if (!alive) return;
        const s = snap?.synthesis;
        if (s?.voice) setDefaultVoice({ voice: s.voice, provider: s.provider || '' });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const items = useMemo(() => {
    const list: Array<{ partNumber: number; segmentIndex: number; voiceover: string; key: string }> = [];
    for (const part of parts) {
      const pn = Number(part.part_number);
      getPartSegmentEntries(part).forEach((s, idx) => {
        if (normalizeSegmentComposeKind(s.type, s) !== 'commentary') return;
        const vo = (s.voiceover || '').trim();
        if (!vo) return;
        list.push({ partNumber: pn, segmentIndex: idx, voiceover: vo, key: voiceKey(pn, idx) });
      });
    }
    return list;
  }, [parts]);

  const generateOne = async (item: { partNumber: number; segmentIndex: number; voiceover: string; key: string }) => {
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先准备视频源');
      return;
    }
    if (!beginTask(voiceTaskKey(item.key))) return;
    // 从 store 读最新值，避免渲染闭包里的旧快照
    const latest = store.getState().commentary;
    const existing = latest.voices[item.key];
    const text = existing?.text ?? item.voiceover;
    const settings = latest.voiceSettings;
    dispatch(
      upsertVoice({
        key: item.key,
        value: {
          partNumber: item.partNumber,
          segmentIndex: item.segmentIndex,
          text,
          voiceId: settings.voiceId,
          speed: settings.speed,
          status: 'generating',
          error: undefined,
        },
      }),
    );
    try {
      const res = await window.viewPoint.generateVoice({
        preparedId: latest.preparedId,
        partNumber: item.partNumber,
        segmentIndex: item.segmentIndex,
        text,
        // 空串表示使用设置中的默认音色，不传给 TTS
        ...(settings.voiceId ? { voiceId: settings.voiceId } : {}),
        speed: settings.speed,
      });
      dispatch(
        patchVoice({
          key: item.key,
          patch: {
            status: 'done',
            outputPath: res.outputPath,
            audioUrl: res.audioUrl,
            version: (existing?.version ?? 0) + 1,
            error: undefined,
            // 记录合成时的台词快照，用于检测「台词改了但没重新合成」
            generatedText: text,
          },
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dispatch(patchVoice({ key: item.key, patch: { status: 'error', error: msg } }));
      throw err;
    } finally {
      endTask(voiceTaskKey(item.key));
    }
  };

  const runGenerateBatch = async (targets: typeof items) => {
    if (!targets.length) {
      message.info('没有需要合成的语音');
      return;
    }
    if (!beginTask(BATCH_VOICE)) return;
    const errors: string[] = [];
    await runWithConcurrency(targets, 5, async (item) => {
      try {
        await generateOne(item);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    });
    endTask(BATCH_VOICE);
    if (errors.length) message.error(errors[0]);
    else message.success('全部语音合成完成');
  };

  const generateAll = async () => {
    if (!items.length) {
      message.warning('脚本里没有可合成的解说台词');
      return;
    }
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先准备视频源');
      return;
    }
    const voices = store.getState().commentary.voices;
    // 跳过已 done 且未过期的项；过期（台词/音色/语速变了）的 done 项需要重新合成
    const targets = items.filter((item) => {
      const v = voices[item.key];
      if (v?.status !== 'done') return true;
      return isVoiceStale(v, c.voiceSettings);
    });
    await runGenerateBatch(targets);
  };

  const retryFailedVoices = async () => {
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先准备视频源');
      return;
    }
    // 只跑 error/idle 项
    const voices = store.getState().commentary.voices;
    const targets = items.filter((item) => {
      const s = voices[item.key]?.status;
      return s === 'error' || s == null || s === 'idle';
    });
    await runGenerateBatch(targets);
  };

  return (
    <Card
      title="生成解说语音片段"
      extra={
        <Space>
          <Button onClick={retryFailedVoices} disabled={allLoading || !items.length}>重试失败项</Button>
          <Button type="primary" loading={allLoading} onClick={generateAll}>一键合成全部语音</Button>
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Space wrap>
          <Text>音色</Text>
          <Select
            style={{ minWidth: 220 }}
            placeholder="在设置中配置后选择"
            value={c.voiceSettings.voiceId}
            onChange={(v) => dispatch(setVoiceSettings({ voiceId: v ?? '' }))}
            options={[
              {
                label: defaultVoice
                  ? `默认：${defaultVoice.voice}${defaultVoice.provider ? ` · ${defaultVoice.provider}` : ''}（来自语音设置）`
                  : '使用设置中的默认音色',
                value: '',
              },
            ]}
            allowClear
          />
          <Text>语速</Text>
          <Slider style={{ width: 140 }} min={0.5} max={2} step={0.1} value={c.voiceSettings.speed}
            onChange={(v) => dispatch(setVoiceSettings({ speed: v }))}
            tooltip={{ formatter: (v) => `${v?.toFixed(1)}x` }} />
        </Space>
        {!items.length ? (
          <Empty description="没有可合成的解说台词" />
        ) : (
          parts.map((part) => {
            const pn = Number(part.part_number);
            const partItems = items.filter((x) => x.partNumber === pn);
            if (!partItems.length) return null;
            return (
              <Card
                key={pn}
                size="small"
                title={
                  <Space wrap>
                    <span>{part.part_title || `Part ${pn}`}</span>
                    <Text type="secondary">可合成台词：{partItems.length}</Text>
                  </Space>
                }
              >
                <Space direction="vertical" style={{ width: '100%' }}>
                  {partItems.map((item) => {
                    const v = c.voices[item.key];
                    const stale = isVoiceStale(v, c.voiceSettings);
                    const statusTag = voiceStatusTag(v?.status);
                    // 对应 Step2 裁剪片段的预览地址，用于画面对照
                    const segUrl = c.segments[segmentKey(item.partNumber, item.segmentIndex)]?.segmentUrl;
                    return (
                      <Card key={item.key} size="small" type="inner"
                        title={
                          <Space>
                            片段 {String(item.segmentIndex + 1).padStart(2, '0')}
                            <Tag color="purple">解说</Tag>
                            <Tag color={statusTag.color}>{statusTag.text}</Tag>
                            {stale ? <Tag color="orange">需重新合成</Tag> : null}
                          </Space>
                        }
                        extra={
                          <Button
                            size="small"
                            loading={runningTasks.has(voiceTaskKey(item.key))}
                            disabled={allLoading}
                            onClick={() =>
                              generateOne(item).catch((err) =>
                                message.error(err instanceof Error ? err.message : String(err)),
                              )
                            }
                          >
                            合成
                          </Button>
                        }
                      >
                        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                          <div style={{ flex: '0 0 320px', width: 320, minWidth: 260 }}>
                            {segUrl ? (
                              <PreviewVideo src={segUrl} height={200} muted playsInline />
                            ) : (
                              <div
                                style={{
                                  height: 140,
                                  borderRadius: 8,
                                  border: '1px dashed rgba(0, 0, 0, 0.12)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: '#999',
                                  fontSize: 12,
                                  padding: 12,
                                  textAlign: 'center',
                                }}
                              >
                                第 2 步未找到对应片段预览（segmentUrl 为空）
                              </div>
                            )}
                          </div>
                          <div style={{ flex: '1 1 320px', minWidth: 280 }}>
                            <Space direction="vertical" style={{ width: '100%' }}>
                              <Input.TextArea
                                rows={2}
                                value={v?.text ?? item.voiceover}
                                onChange={(e) =>
                                  dispatch(
                                    upsertVoice({
                                      key: item.key,
                                      value: {
                                        partNumber: item.partNumber,
                                        segmentIndex: item.segmentIndex,
                                        text: e.target.value,
                                        voiceId: c.voiceSettings.voiceId,
                                        speed: c.voiceSettings.speed,
                                        status: v?.status ?? 'idle',
                                      },
                                    }),
                                  )
                                }
                              />
                              {stale ? <Text type="warning">台词或音色/语速已修改，请重新合成后再进行 Step4 合并</Text> : null}
                              {v?.error ? <Text type="danger">{v.error}</Text> : null}
                              {v?.status === 'done' && v.audioUrl ? (
                                <PreviewAudio
                                  src={`${v.audioUrl}${v.audioUrl.includes('?') ? '&' : '?'}v=${v.version || 1}`}
                                  speed={c.voiceSettings.speed}
                                />
                              ) : null}
                            </Space>
                          </div>
                        </div>
                      </Card>
                    );
                  })}
                </Space>
              </Card>
            );
          })
        )}
      </Space>
    </Card>
  );
}
