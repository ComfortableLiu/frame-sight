import { useMemo, useState } from 'react';
import {
  App,
  Card,
  Button,
  Tag,
  Space,
  Typography,
} from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectScriptParts,
  patchSegment,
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
import { isVoiceStale } from './Step3Page.js';
import {
  beginTask,
  endTask,
  useRunningTasks,
  mergeTaskKey,
  BATCH_MERGE,
} from './runningTasks.js';
import { SubtitleStyleModal } from './SubtitleStyleModal.js';

const { Text } = Typography;

export function Step4Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const parts = useSelector(selectScriptParts);
  const runningTasks = useRunningTasks();
  const { message } = App.useApp();
  const [styleOpen, setStyleOpen] = useState(false);

  const allLoading = runningTasks.has(BATCH_MERGE);

  const items = useMemo(() => {
    const list: Array<{ partNumber: number; segmentIndex: number; segKey: string; voiceKey: string; voiceover: string }> = [];
    for (const part of parts) {
      const pn = Number(part.part_number);
      getPartSegmentEntries(part).forEach((s, idx) => {
        if (normalizeSegmentComposeKind(s.type, s) !== 'commentary') return;
        // voiceover 为空的解说段没有配音可合并，直接不出现在列表里
        if (!(s.voiceover || '').trim() && !c.voices[voiceKey(pn, idx)]?.text?.trim()) return;
        list.push({
          partNumber: pn,
          segmentIndex: idx,
          segKey: segmentKey(pn, idx),
          voiceKey: voiceKey(pn, idx),
          voiceover: s.voiceover || '',
        });
      });
    }
    return list;
  }, [parts, c.voices]);

  // 字幕样式弹窗的样例视频与预览文本：取第一个有可用 URL 的解说片段，
  // 优先级 mergedUrl > mergedBaseUrl > segmentUrl；文本取第一条解说台词并截断
  const subtitlePreview = useMemo(() => {
    for (const item of items) {
      const seg = c.segments[item.segKey];
      const url = seg?.mergedUrl || seg?.mergedBaseUrl || seg?.segmentUrl;
      if (!url) continue;
      const raw = (c.voices[item.voiceKey]?.text || item.voiceover).trim();
      return { url, text: raw.length > 30 ? `${raw.slice(0, 30)}…` : raw };
    }
    return { url: '', text: '' };
  }, [items, c.segments, c.voices]);

  const mergeOne = async (item: (typeof items)[number]) => {
    if (!beginTask(mergeTaskKey(item.segKey))) return;
    try {
      // 执行时从 store 读最新状态，避免渲染闭包里的旧快照
      const latest = store.getState().commentary;
      const seg = latest.segments[item.segKey];
      const voice = latest.voices[item.voiceKey];
      const burnText = (voice?.text || item.voiceover).trim();
      if (!burnText) throw new Error('该段没有解说台词，无需合并');
      if (!seg?.outputPath || !voice?.outputPath) {
        throw new Error('缺少裁剪或配音产物');
      }
      if (!latest.preparedId) throw new Error('缺少 preparedId');
      if (isVoiceStale(voice, latest.voiceSettings)) {
        throw new Error('台词已修改，请回 Step3 重新合成');
      }
      dispatch(
        patchSegment({
          key: item.segKey,
          patch: { mergedStatus: 'merging', mergedError: undefined },
          invalidateDownstream: false,
        }),
      );
      try {
        // merge 前先取配音时长：解说段的源区间按配音长度界定，作为 Step5 时间对齐的基准
        const voiceDurRes = await window.viewPoint.getMediaDurationSeconds(voice.outputPath);
        const voiceDur = Number.isFinite(voiceDurRes?.durationSeconds) ? Number(voiceDurRes.durationSeconds) : 0;
        const sourceStartMs = Math.max(0, Math.floor(seg.startMs));
        const sourceEndMs = Math.max(sourceStartMs, sourceStartMs + Math.floor(voiceDur * 1000));
        const merged = await window.viewPoint.mergeSegmentWithVoice({
          preparedId: latest.preparedId,
          partNumber: item.partNumber,
          segmentIndex: item.segmentIndex,
          segmentPath: seg.outputPath,
          voicePath: voice.outputPath,
          inputPath: latest.inputPath,
          startMs: seg.startMs,
        });
        dispatch(
          patchSegment({
            key: item.segKey,
            patch: {
              mergedStatus: 'burning',
              mergedBaseOutputPath: merged.outputPath,
              mergedBaseUrl: merged.outputUrl,
            },
            invalidateDownstream: false,
          }),
        );
        const burned = await window.viewPoint.burnSubtitles({
          preparedId: latest.preparedId,
          partNumber: item.partNumber,
          segmentIndex: item.segmentIndex,
          mergedVideoPath: merged.outputPath,
          voiceAudioPath: voice.outputPath,
          text: burnText,
          ...latest.subtitleSettings,
        });
        dispatch(
          patchSegment({
            key: item.segKey,
            patch: {
              mergedStatus: 'done',
              mergedOutputPath: burned.outputPath,
              mergedUrl: burned.url,
              mergedError: undefined,
              sourceStartMs,
              sourceEndMs,
            },
            invalidateDownstream: false,
          }),
        );
      } catch (err) {
        // 任一步失败都置 error；mergedOutputPath 可能残留旧值，完成判定必须看 mergedStatus==='done'
        const msg = err instanceof Error ? err.message : String(err);
        dispatch(
          patchSegment({
            key: item.segKey,
            patch: { mergedStatus: 'error', mergedError: msg },
            invalidateDownstream: false,
          }),
        );
        throw err;
      }
    } finally {
      endTask(mergeTaskKey(item.segKey));
    }
  };

  /**
   * 仅重烧字幕：底版（mergedBase）与配音仍有效时跳过 merge，直接在底版上重烧。
   * 字幕样式变更后的产物失效走这条路径；burn 产物 hash 含全部样式参数，同参数命中缓存是期望行为。
   */
  const reburnOne = async (item: (typeof items)[number]) => {
    if (!beginTask(mergeTaskKey(item.segKey))) return;
    try {
      // 执行时从 store 读最新状态，避免渲染闭包里的旧快照
      const latest = store.getState().commentary;
      const seg = latest.segments[item.segKey];
      const voice = latest.voices[item.voiceKey];
      const burnText = (voice?.text || item.voiceover).trim();
      if (!burnText) throw new Error('该段没有解说台词，无需烧录字幕');
      if (!seg?.mergedBaseOutputPath || !voice?.outputPath) {
        throw new Error('缺少无字幕底版或配音产物，请重新合并');
      }
      if (!latest.preparedId) throw new Error('缺少 preparedId');
      if (isVoiceStale(voice, latest.voiceSettings)) {
        throw new Error('台词已修改，请回 Step3 重新合成并重新合并');
      }
      dispatch(
        patchSegment({
          key: item.segKey,
          patch: { mergedStatus: 'burning', mergedError: undefined },
          invalidateDownstream: false,
        }),
      );
      try {
        const burned = await window.viewPoint.burnSubtitles({
          preparedId: latest.preparedId,
          partNumber: item.partNumber,
          segmentIndex: item.segmentIndex,
          mergedVideoPath: seg.mergedBaseOutputPath,
          voiceAudioPath: voice.outputPath,
          text: burnText,
          ...latest.subtitleSettings,
        });
        dispatch(
          patchSegment({
            key: item.segKey,
            patch: {
              mergedStatus: 'done',
              mergedOutputPath: burned.outputPath,
              mergedUrl: burned.url,
              mergedError: undefined,
            },
            invalidateDownstream: false,
          }),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        dispatch(
          patchSegment({
            key: item.segKey,
            patch: { mergedStatus: 'error', mergedError: msg },
            invalidateDownstream: false,
          }),
        );
        throw err;
      }
    } finally {
      endTask(mergeTaskKey(item.segKey));
    }
  };

  /** 底版与配音仍有效时可仅重烧字幕（样式变更场景），否则需要完整 merge。 */
  const canReburnOnly = (segKey: string, vKey: string): boolean => {
    const latest = store.getState().commentary;
    const seg = latest.segments[segKey];
    const voice = latest.voices[vKey];
    return Boolean(seg?.mergedBaseOutputPath && voice?.outputPath) &&
      !isVoiceStale(voice, latest.voiceSettings);
  };

  const runMergeBatch = async (targets: typeof items) => {
    if (!targets.length) {
      message.info('所有片段均已合并，无需操作');
      return;
    }
    if (!beginTask(BATCH_MERGE)) return;
    const errors: string[] = [];
    let reburnCount = 0;
    let mergeCount = 0;
    await runWithConcurrency(targets, 4, async (item) => {
      try {
        // 底版可用时优先仅重烧字幕，跳过 merge
        if (canReburnOnly(item.segKey, item.voiceKey)) {
          await reburnOne(item);
          reburnCount += 1;
        } else {
          await mergeOne(item);
          mergeCount += 1;
        }
      } catch (err) {
        errors.push(`Part ${item.partNumber} 片段 #${item.segmentIndex + 1}: ${err instanceof Error ? err.message : err}`);
      }
    });
    endTask(BATCH_MERGE);
    if (errors.length) {
      errors.slice(0, 3).forEach((e) => message.error(e));
      if (errors.length > 3) message.warning(`另有 ${errors.length - 3} 个片段失败`);
      return;
    }
    // 汇报实际执行路径，让用户知道哪些走了快速重烧、哪些是完整合并
    const parts: string[] = [];
    if (mergeCount) parts.push(`完整合并 ${mergeCount} 段`);
    if (reburnCount) parts.push(`仅重烧字幕 ${reburnCount} 段`);
    message.success(parts.length ? `完成：${parts.join('，')}` : '全部合并完成');
  };

  const mergeAll = async () => {
    // 跳过已 done 项
    const segs = store.getState().commentary.segments;
    await runMergeBatch(items.filter((item) => segs[item.segKey]?.mergedStatus !== 'done'));
  };

  const retryFailedMerges = async () => {
    // 只跑 error/idle 项
    const segs = store.getState().commentary.segments;
    await runMergeBatch(
      items.filter((item) => {
        const s = segs[item.segKey]?.mergedStatus;
        return s === 'error' || s == null || s === 'idle';
      }),
    );
  };

  return (
    <Card
      title="合并解说与原片"
      extra={
        <Space>
          {/* 样式保存只影响后续合并/重烧，批量合并进行中仍允许修改 */}
          <Button onClick={() => setStyleOpen(true)}>字幕样式</Button>
          <Button onClick={retryFailedMerges} disabled={allLoading || !items.length}>重试失败项</Button>
          <Button type="primary" loading={allLoading} onClick={mergeAll}>全部合并（跳过已完成）</Button>
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        {items.map((item) => {
          const seg = c.segments[item.segKey];
          const voice = c.voices[item.voiceKey];
          const missing = !seg?.outputPath || !voice?.outputPath;
          const stale = isVoiceStale(voice, c.voiceSettings);
          const mergedStatus = seg?.mergedStatus ?? 'idle';
          const done = mergedStatus === 'done';
          const failed = mergedStatus === 'error';
          const running = runningTasks.has(mergeTaskKey(item.segKey)) || mergedStatus === 'merging' || mergedStatus === 'burning';
          // 底版存在且配音未过期：样式变更后可仅重烧字幕，完整 merge 入口仍保留（语音变了必须重 merge）
          const reburnable = !done && Boolean(seg?.mergedBaseOutputPath && voice?.outputPath) && !stale;
          const reportError = (err: unknown) =>
            message.error(err instanceof Error ? err.message : String(err));
          return (
            <Card key={item.segKey} size="small" type="inner"
              title={
                <Space>
                  Part {item.partNumber} · 片段 {String(item.segmentIndex + 1).padStart(2, '0')}
                  <Tag color="purple">解说</Tag>
                  <Tag color={done ? 'green' : failed ? 'red' : missing ? 'default' : running ? 'processing' : 'blue'}>
                    {done
                      ? '已合并'
                      : failed
                        ? '合并失败'
                        : running
                          ? mergedStatus === 'burning'
                            ? '烧录字幕中'
                            : '合并中'
                          : missing
                            ? '缺前置产物'
                            : '可合并'}
                  </Tag>
                  {stale ? <Tag color="orange">台词已改，需回 Step3 重新合成</Tag> : null}
                </Space>
              }
              extra={
                <Space>
                  {reburnable ? (
                    <Button
                      size="small"
                      type="primary"
                      loading={running}
                      onClick={() => reburnOne(item).catch(reportError)}
                    >
                      仅重烧字幕
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    loading={running}
                    disabled={missing || stale}
                    onClick={() => mergeOne(item).catch(reportError)}
                  >
                    {reburnable ? '重新合并' : failed ? '重试' : '合并解说'}
                  </Button>
                </Space>
              }
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                <div style={{ flex: '0 0 320px', width: 320, minWidth: 260 }}>
                  {done && seg?.mergedUrl ? (
                    <PreviewVideo src={seg.mergedUrl} height={200} />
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
                      合并后可预览成片
                    </div>
                  )}
                </div>
                <div style={{ flex: '1 1 320px', minWidth: 280 }}>
                  <Space direction="vertical" style={{ width: '100%' }}>
                    <Text type="secondary">{voice?.text || item.voiceover}</Text>
                    {failed && seg?.mergedError ? <Text type="danger">{seg.mergedError}</Text> : null}
                  </Space>
                </div>
              </div>
            </Card>
          );
        })}
      </Space>

      <SubtitleStyleModal
        open={styleOpen}
        onClose={() => setStyleOpen(false)}
        previewUrl={subtitlePreview.url}
        previewText={subtitlePreview.text}
      />
    </Card>
  );
}
