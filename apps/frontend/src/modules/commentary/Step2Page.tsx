import { useEffect, useRef, useState } from 'react';
import { App, Card, Button, Tag, Space, Modal, InputNumber, Typography } from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectScriptParts,
  upsertSegment,
  patchSegment,
} from '../../store/commentarySlice.js';
import {
  getPartSegmentEntries,
  getSegmentTimeRange,
  normalizeSegmentComposeKind,
  segmentKey,
  formatMs,
} from '../../types/script.js';
import { store } from '../../store/index.js';
import { runWithConcurrency } from './commentaryUtils.js';
import { PreviewVideo } from './PreviewVideo.js';
import {
  beginTask,
  endTask,
  useRunningTasks,
  clipTaskKey,
  BATCH_CLIP,
} from './runningTasks.js';

const { Text } = Typography;

type TuneState = {
  key: string;
  partNumber: number;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  kind: 'commentary' | 'original_clip';
};

export function Step2Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const parts = useSelector(selectScriptParts);
  const runningTasks = useRunningTasks();
  const [tune, setTune] = useState<TuneState | null>(null);
  const tuneVideoRef = useRef<HTMLVideoElement>(null);
  // 微调预览当前播放位置（预览视频自身的毫秒，展示时加 tuneBaseMs 换算为源视频绝对时间）
  const [currentMs, setCurrentMs] = useState(0);
  const { message } = App.useApp();

  const clippingAll = runningTasks.has(BATCH_CLIP);

  // 初始化 segments
  useEffect(() => {
    if (!parts.length) return;
    for (const part of parts) {
      const pn = Number(part.part_number);
      getPartSegmentEntries(part).forEach((s, idx) => {
        const key = segmentKey(pn, idx);
        const existing = c.segments[key];
        const range = getSegmentTimeRange(s);
        const kind = normalizeSegmentComposeKind(s.type, s);
        dispatch(
          upsertSegment({
            key,
            value: {
              partNumber: pn,
              segmentIndex: idx,
              startMs: existing?.startMs ?? range.startMs,
              endMs: existing?.endMs ?? range.endMs,
              status: existing?.status ?? 'idle',
              ...(kind === 'original_clip'
                ? { removeBackgroundAudio: existing?.removeBackgroundAudio ?? false }
                : {}),
            },
          }),
        );
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parts]);

  // 微调预览：优先用源视频（时间基准与 startMs/endMs 一致，都是源视频绝对毫秒）；
  // sourceUrl 不可用时回退到已裁剪片段预览，此时 t=0 对应片段起点，需要加 base 偏移
  const tuneSeg = tune ? c.segments[tune.key] : undefined;
  const tuneUseSource = Boolean(c.sourceUrl);
  const tuneVideoSrc = tuneUseSource ? c.sourceUrl : tuneSeg?.segmentUrl || '';
  const tuneBaseMs = tuneUseSource ? 0 : tuneSeg?.startMs ?? 0;

  // Modal 打开后自动 seek 到 startMs 对应的预览位置
  useEffect(() => {
    if (!tune) return;
    const v = tuneVideoRef.current;
    if (!v) return;
    const seek = () => {
      v.currentTime = Math.max(0, (tune.startMs - tuneBaseMs) / 1000);
    };
    if (v.readyState >= 1) seek();
    else v.addEventListener('loadedmetadata', seek, { once: true });
    return () => v.removeEventListener('loadedmetadata', seek);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tune?.key, tuneVideoSrc]);

  const clipOne = async (partNumber: number, segmentIndex: number) => {
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先在第 1 步上传并准备视频源');
      return;
    }
    const key = segmentKey(partNumber, segmentIndex);
    if (!beginTask(clipTaskKey(key))) return;
    // 派发时快照时间参数，完成写回前校验，防止与在途微调竞态
    const segAtStart = store.getState().commentary.segments[key];
    const startSnapshot = segAtStart?.startMs ?? 0;
    const endSnapshot = segAtStart?.endMs ?? 0;
    dispatch(patchSegment({ key, patch: { status: 'clipping', error: undefined } }));
    try {
      const res = await window.viewPoint.clipSegmentEx({
        preparedId: c.preparedId,
        partNumber,
        segmentIndex,
        startMs: Math.max(0, Math.floor(startSnapshot)),
        endMs: Math.max(0, Math.floor(endSnapshot)),
        inputPath: c.inputPath,
      });
      const latest = store.getState().commentary.segments[key];
      if (!latest || latest.startMs !== startSnapshot || latest.endMs !== endSnapshot) {
        // 任务在途期间时间被微调修改：本次产物对应旧时间，丢弃并提示重新裁剪
        dispatch(patchSegment({ key, patch: { status: 'idle' }, invalidateDownstream: false }));
        message.warning(`片段 ${segmentIndex + 1} 的时间已在裁剪期间被修改，请重新裁剪`);
        return;
      }
      dispatch(
        patchSegment({
          key,
          patch: {
            status: 'done',
            outputPath: res.outputPath,
            segmentUrl: res.segmentUrl,
            error: undefined,
          },
          invalidateDownstream: false,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dispatch(patchSegment({ key, patch: { status: 'error', error: msg }, invalidateDownstream: false }));
      throw err;
    } finally {
      endTask(clipTaskKey(key));
    }
  };

  const collectClipJobs = (
    filter: (status: string | undefined) => boolean,
  ): Array<{ partNumber: number; segmentIndex: number }> => {
    const jobs: Array<{ partNumber: number; segmentIndex: number }> = [];
    const segs = store.getState().commentary.segments;
    for (const part of parts) {
      const pn = Number(part.part_number);
      getPartSegmentEntries(part).forEach((_, idx) => {
        const key = segmentKey(pn, idx);
        const status = segs[key]?.status;
        // 跳过已 done 项
        if (status === 'done') return;
        if (!filter(status)) return;
        jobs.push({ partNumber: pn, segmentIndex: idx });
      });
    }
    return jobs;
  };

  const runClipBatch = async (jobs: Array<{ partNumber: number; segmentIndex: number }>) => {
    if (!jobs.length) {
      message.info('没有需要裁剪的片段');
      return;
    }
    if (!beginTask(BATCH_CLIP)) return;
    const errors: string[] = [];
    await runWithConcurrency(jobs, 4, async (job) => {
      try {
        await clipOne(job.partNumber, job.segmentIndex);
      } catch (err) {
        errors.push(`Part ${job.partNumber} 片段 #${job.segmentIndex + 1}: ${err instanceof Error ? err.message : err}`);
      }
    });
    endTask(BATCH_CLIP);
    if (errors.length) errors.slice(0, 5).forEach((e) => message.error(e));
    else message.success('全部裁剪完成');
  };

  const clipAll = async () => {
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先在第 1 步上传并准备视频源');
      return;
    }
    await runClipBatch(collectClipJobs(() => true));
  };

  const retryFailedClips = async () => {
    if (!c.preparedId) {
      message.error('缺少 preparedId：请先在第 1 步上传并准备视频源');
      return;
    }
    // 只跑 error/idle 项
    await runClipBatch(collectClipJobs((s) => s === 'error' || s == null || s === 'idle'));
  };

  // 校验并写回微调时间；reclip=true 时保存后立即对该片段触发重裁（复用 clipOne 的在途防护）
  const confirmTune = (reclip: boolean) => {
    if (!tune) return;
    const seg = c.segments[tune.key];
    const origStart = seg?.startMs ?? 0;
    const origEnd = seg?.endMs ?? 0;
    const changed = tune.startMs !== origStart || tune.endMs !== origEnd;
    if (changed) {
      if (!Number.isFinite(tune.startMs) || tune.startMs < 0) {
        message.error('开始时间必须是不小于 0 的毫秒数');
        return;
      }
      if (tune.kind === 'commentary') {
        // 解说段时长由配音决定，只校验开始时间合法
        if (tune.startMs >= origEnd) {
          message.error('开始时间必须小于当前结束时间');
          return;
        }
      } else if (tune.startMs >= tune.endMs) {
        message.error('开始时间必须小于结束时间');
        return;
      }
      dispatch(
        patchSegment({
          key: tune.key,
          patch: { startMs: tune.startMs, endMs: tune.endMs },
        }),
      );
    } else if (!reclip) {
      // 未改任何值且不要求重裁：直接关闭，不触发下游失效
      setTune(null);
      return;
    }
    const { partNumber, segmentIndex } = tune;
    setTune(null);
    if (reclip) {
      if (clippingAll) {
        message.warning('批量裁剪进行中，请稍后再单独重裁');
        return;
      }
      clipOne(partNumber, segmentIndex).catch((err) =>
        message.error(err instanceof Error ? err.message : String(err)),
      );
    }
  };

  return (
    <Card
      title="裁剪原视频片段"
      extra={
        <Space>
          <Button onClick={retryFailedClips} disabled={clippingAll || !parts.length}>
            重试失败项
          </Button>
          <Button type="primary" loading={clippingAll} onClick={clipAll} disabled={!parts.length}>
            全部裁剪
          </Button>
        </Space>
      }
    >
      {!parts.length ? (
        <Text type="secondary">请先在第 1 步生成脚本</Text>
      ) : (
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          {parts.map((part) => {
            const pn = Number(part.part_number);
            const entries = getPartSegmentEntries(part);
            return (
              <Card key={pn} size="small" title={part.part_title || part.content_title || `Part ${pn}`}>
                <Space direction="vertical" style={{ width: '100%' }}>
                  {entries.map((s, idx) => {
                    const key = segmentKey(pn, idx);
                    const seg = c.segments[key];
                    const kind = normalizeSegmentComposeKind(s.type, s);
                    const running = runningTasks.has(clipTaskKey(key));
                    return (
                      <Card key={key} size="small" type="inner"
                        title={
                          <Space>
                            片段 {String(idx + 1).padStart(2, '0')}
                            <Tag color={kind === 'commentary' ? 'purple' : 'blue'}>
                              {kind === 'commentary' ? '解说' : '原片'}
                            </Tag>
                            <Tag>{seg?.status || 'idle'}</Tag>
                          </Space>
                        }
                        extra={
                          <Space>
                            <Button
                              size="small"
                              loading={running || seg?.status === 'clipping'}
                              disabled={running}
                              onClick={() =>
                                clipOne(pn, idx).catch((err) =>
                                  message.error(err instanceof Error ? err.message : String(err)),
                                )
                              }
                            >
                              {seg?.status === 'done' ? '重新裁剪' : '裁剪'}
                            </Button>
                            <Button
                              size="small"
                              disabled={clippingAll || running}
                              onClick={() => {
                                setCurrentMs(0);
                                setTune({
                                  key,
                                  partNumber: pn,
                                  segmentIndex: idx,
                                  startMs: seg?.startMs ?? 0,
                                  endMs: seg?.endMs ?? 0,
                                  kind,
                                });
                              }}
                            >
                              微调
                            </Button>
                          </Space>
                        }
                      >
                        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                          <div style={{ flex: '0 0 320px', width: 320, minWidth: 260 }}>
                            {seg?.status === 'done' && seg.segmentUrl ? (
                              <PreviewVideo src={seg.segmentUrl} height={200} />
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
                                裁剪后可预览片段
                              </div>
                            )}
                          </div>
                          <div style={{ flex: '1 1 320px', minWidth: 280 }}>
                            <Space direction="vertical" style={{ width: '100%' }}>
                              <Text type="secondary" ellipsis>
                                {s.description || s.voiceover || ''}
                              </Text>
                              <Text type="secondary">
                                {formatMs(seg?.startMs ?? 0)} → {formatMs(seg?.endMs ?? 0)}
                                {kind === 'commentary' ? '（解说段实际时长由配音决定）' : ''}
                              </Text>
                              {seg?.error ? <Text type="danger">{seg.error}</Text> : null}
                            </Space>
                          </div>
                        </div>
                      </Card>
                    );
                  })}
                </Space>
              </Card>
            );
          })}
        </Space>
      )}

      <Modal
        open={!!tune}
        title="微调片段时间（毫秒，基于源视频）"
        onCancel={() => setTune(null)}
        footer={
          <Space>
            <Button onClick={() => setTune(null)}>取消</Button>
            <Button onClick={() => confirmTune(false)}>仅保存</Button>
            <Button
              type="primary"
              loading={tune ? runningTasks.has(clipTaskKey(tune.key)) : false}
              disabled={clippingAll}
              onClick={() => confirmTune(true)}
            >
              保存并重新裁剪
            </Button>
          </Space>
        }
      >
        {tune ? (
          <Space direction="vertical">
            <Space wrap>
              <Text>开始</Text>
              <Button size="small" onClick={() => setTune({ ...tune, startMs: Math.max(0, tune.startMs - 200) })}>-200</Button>
              <InputNumber value={tune.startMs} onChange={(v) => setTune({ ...tune, startMs: Number(v) || 0 })} />
              <Button size="small" onClick={() => setTune({ ...tune, startMs: tune.startMs + 200 })}>+200</Button>
              <Text type="secondary">{formatMs(tune.startMs)}</Text>
            </Space>
            {tune.kind === 'commentary' ? (
              <Text type="secondary">解说片段的结束点由配音时长决定（Step4 合并时按配音重裁），此处仅可微调开始时间</Text>
            ) : (
              <Space wrap>
                <Text>结束</Text>
                <Button size="small" onClick={() => setTune({ ...tune, endMs: Math.max(0, tune.endMs - 200) })}>-200</Button>
                <InputNumber value={tune.endMs} onChange={(v) => setTune({ ...tune, endMs: Number(v) || 0 })} />
                <Button size="small" onClick={() => setTune({ ...tune, endMs: tune.endMs + 200 })}>+200</Button>
                <Text type="secondary">{formatMs(tune.endMs)}</Text>
              </Space>
            )}
            {tuneVideoSrc ? (
              <video
                ref={tuneVideoRef}
                src={tuneVideoSrc}
                controls
                style={{ width: '100%', maxHeight: 240, background: '#000' }}
                onTimeUpdate={(e) => setCurrentMs(Math.floor(e.currentTarget.currentTime * 1000))}
              />
            ) : (
              <Text type="secondary">暂无可预览视频（源视频不可用且尚未裁剪）</Text>
            )}
            <Text type="secondary">当前：{formatMs(currentMs + tuneBaseMs)}</Text>
            <Space wrap>
              <Button
                size="small"
                onClick={() => {
                  const v = tuneVideoRef.current;
                  // 预览是源视频时直接取绝对毫秒；回退片段预览时加片段起点偏移
                  if (v) setTune({ ...tune, startMs: Math.floor(v.currentTime * 1000) + tuneBaseMs });
                }}
              >
                用当前帧设为开始
              </Button>
              {tune.kind !== 'commentary' ? (
                <Button
                  size="small"
                  onClick={() => {
                    const v = tuneVideoRef.current;
                    if (v) setTune({ ...tune, endMs: Math.floor(v.currentTime * 1000) + tuneBaseMs });
                  }}
                >
                  用当前帧设为结束
                </Button>
              ) : null}
              <Button
                size="small"
                onClick={() => {
                  const v = tuneVideoRef.current;
                  if (v) {
                    v.currentTime = Math.max(0, (tune.startMs - tuneBaseMs) / 1000);
                    void v.play();
                  }
                }}
              >
                从开始点播放
              </Button>
              {tune.kind !== 'commentary' ? (
                <Button
                  size="small"
                  onClick={() => {
                    const v = tuneVideoRef.current;
                    if (v) v.currentTime = Math.max(0, (tune.endMs - tuneBaseMs) / 1000);
                  }}
                >
                  跳到结束点
                </Button>
              ) : null}
            </Space>
          </Space>
        ) : null}
      </Modal>
    </Card>
  );
}
