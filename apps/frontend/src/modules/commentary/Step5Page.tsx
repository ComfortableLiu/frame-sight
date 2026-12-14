import { useEffect, useRef, useState } from 'react';
import {
  App,
  Card,
  Button,
  Space,
  Select,
  Modal,
  Slider,
  Input,
  Switch,
  Progress,
  Typography,
  Tag,
  Tooltip,
} from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectScriptParts,
  setComposeAudioSettings,
  setFinalPart,
  addWatermarkHistory,
  removeWatermarkHistory,
  patchSegment,
} from '../../store/commentarySlice.js';
import {
  getPartSegmentEntries,
  normalizeSegmentComposeKind,
  segmentKey,
} from '../../types/script.js';
import { store } from '../../store/index.js';
import { PreviewVideo } from './PreviewVideo.js';

const { Text } = Typography;

/** 需要对齐的片段信息：新起点、原终点、类型与序号（供就地重裁用） */
interface AlignmentAdjustment {
  key: string;
  segmentIndex: number;
  startMs: number;
  endMs: number;
  kind: 'commentary' | 'original_clip';
}

export function Step5Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const parts = useSelector(selectScriptParts);
  const [composing, setComposing] = useState(false);
  const [progressOpen, setProgressOpen] = useState(false);
  const [progress, setProgress] = useState<{ step?: string; ratio?: number; status?: string } | null>(null);
  const [bgmOpen, setBgmOpen] = useState(false);
  const [wmOpen, setWmOpen] = useState(false);
  // 去背景音预览：按片段 key 记录加载中状态，结果用 Modal 播放
  const [previewingVocalKey, setPreviewingVocalKey] = useState('');
  const [vocalPreview, setVocalPreview] = useState<{ url: string; title: string } | null>(null);
  // 标记当前合成任务是否由本页面发起（区分页面前已存在的外部任务）
  const ownTaskRef = useRef(false);
  const { message, modal } = App.useApp();

  // 页面挂载时查询是否有进行中的成片合成任务（主进程同一时间只允许一个）：
  // 有则禁用合成按钮并展示进度，任务结束后自动解除
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const check = async () => {
      try {
        const st = await window.viewPoint.composeProgressStatus();
        if (stopped) return;
        if (st.active) {
          setComposing(true);
          setProgressOpen(true);
          setProgress(st);
          timer = window.setTimeout(check, 800);
        } else if (!ownTaskRef.current) {
          setComposing(false);
          setProgressOpen(false);
        }
      } catch {
        // 状态查询失败忽略
      }
    };
    void check();
    return () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, []);

  // 扫描需要对齐的片段：与前一段间隙在 (0, 1000]ms 内则吸附到前一段结尾
  const computeAlignments = (partNumber: number, scriptPart: (typeof parts)[number]): AlignmentAdjustment[] => {
    const entries = getPartSegmentEntries(scriptPart);
    const adjustments: AlignmentAdjustment[] = [];
    let prevEnd: number | null = null;
    for (let idx = 0; idx < entries.length; idx++) {
      const key = segmentKey(partNumber, idx);
      const seg = c.segments[key];
      let startMs = Number(seg?.sourceStartMs ?? seg?.startMs ?? 0);
      const endMs = Number(seg?.sourceEndMs ?? seg?.endMs ?? 0);
      if (prevEnd != null && Number.isFinite(startMs)) {
        const gap = startMs - prevEnd;
        if (gap > 0 && gap <= 1000) {
          startMs = prevEnd;
          adjustments.push({
            key,
            segmentIndex: idx,
            startMs: Math.floor(prevEnd),
            endMs,
            kind: normalizeSegmentComposeKind(entries[idx].type, entries[idx]),
          });
        }
      }
      if (Number.isFinite(endMs)) prevEnd = Math.max(startMs, endMs);
    }
    return adjustments;
  };

  /**
   * 应用对齐：就地微调，不作废产物、不中止合成。
   * - 原片片段：剩余长度 >100ms 时直接按新区间重裁（clipSegmentEx），成功后回写产物与时间基准；
   *   重裁失败仅告警并沿用原片段（时间基准也不动）
   * - 解说片段：merged 视频本身按配音时长从 startMs 重裁，≤1s 偏移可接受，只回写 sourceStartMs/sourceEndMs
   */
  const applyAlignments = async (partNumber: number, adjustments: AlignmentAdjustment[]) => {
    const latest = store.getState().commentary;
    let recutCount = 0;
    for (const a of adjustments) {
      const seg = latest.segments[a.key];
      if (
        a.kind === 'original_clip' &&
        seg?.outputPath &&
        latest.preparedId &&
        Number.isFinite(a.endMs) &&
        a.endMs - a.startMs > 100
      ) {
        try {
          const recut = await window.viewPoint.clipSegmentEx({
            preparedId: latest.preparedId,
            partNumber,
            segmentIndex: a.segmentIndex,
            startMs: a.startMs,
            endMs: Math.floor(a.endMs),
            inputPath: latest.inputPath || undefined,
          });
          dispatch(
            patchSegment({
              key: a.key,
              patch: {
                outputPath: recut.outputPath,
                segmentUrl: recut.segmentUrl,
                startMs: a.startMs,
                sourceStartMs: a.startMs,
                sourceEndMs: Math.floor(a.endMs),
              },
              invalidateDownstream: false,
            }),
          );
          recutCount += 1;
          continue;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          message.warning(`片段 ${a.segmentIndex + 1} 就地重裁失败，沿用原片段（${msg}）`);
          continue;
        }
      }
      // 解说段 / 不满足重裁条件的原片段：只回写时间基准
      dispatch(
        patchSegment({
          key: a.key,
          patch: {
            sourceStartMs: a.startMs,
            sourceEndMs: Number.isFinite(a.endMs) ? Math.floor(Math.max(a.startMs, a.endMs)) : undefined,
          },
          invalidateDownstream: false,
        }),
      );
    }
    message.success(`已就地微调对齐 ${adjustments.length} 段${recutCount ? `（其中重裁 ${recutCount} 段）` : ''}`);
  };

  const composePart = async (
    partNumber: number,
    scriptPart: (typeof parts)[number],
  ): Promise<{ cancelled?: boolean } | void> => {
    const entries = getPartSegmentEntries(scriptPart);

    // 时间连续性对齐：就地微调重裁，产物齐全时需用户确认，确认后继续本次合成
    const adjustments = computeAlignments(partNumber, scriptPart);
    if (adjustments.length) {
      const latest = store.getState().commentary;
      const hasProducts = adjustments.some((a) => {
        const seg = latest.segments[a.key];
        return Boolean(seg?.outputPath || seg?.mergedOutputPath);
      });
      const confirmed = hasProducts
        ? await new Promise<boolean>((resolve) => {
            modal.confirm({
              title: '时间连续性对齐',
              content: `检测到 ${adjustments.length} 段存在不超过 1 秒的空隙。将就地微调重裁这些片段（原片段按新区间重裁、解说段按配音时长对齐），不会作废已有产物，随后继续本次合成。是否继续？`,
              okText: '对齐并继续合成',
              cancelText: '保持原时间',
              onOk: () => resolve(true),
              onCancel: () => resolve(false),
            });
          })
        : true;
      if (confirmed) {
        await applyAlignments(partNumber, adjustments);
      }
    }

    // 对齐可能已重裁并回写产物，统一从 store 读最新状态构建合成清单
    const current = store.getState().commentary;
    const composeItems: Array<{ videoPath: string; type: 'commentary' | 'original_clip'; removeBackgroundAudio?: boolean }> = [];
    const missing: string[] = [];
    for (let idx = 0; idx < entries.length; idx++) {
      const s = entries[idx];
      const key = segmentKey(partNumber, idx);
      const seg = current.segments[key];
      const kind = normalizeSegmentComposeKind(s.type, s);
      if (kind === 'commentary') {
        if (seg?.mergedOutputPath) {
          composeItems.push({ videoPath: seg.mergedOutputPath, type: 'commentary' });
        } else {
          missing.push(`片段${idx + 1}（解说未合并）`);
        }
      } else if (seg?.outputPath) {
        composeItems.push({
          videoPath: seg.outputPath,
          type: 'original_clip',
          removeBackgroundAudio: seg.removeBackgroundAudio ?? false,
        });
      } else {
        missing.push(`片段${idx + 1}（原片未裁剪）`);
      }
    }
    // 片段缺失聚合成一条提示，避免逐条刷屏
    if (missing.length) {
      message.warning(`已跳过 ${missing.length} 个未就绪片段：${missing.join('、')}`);
    }

    if (!composeItems.length) {
      message.error('没有可用于合成的片段');
      return;
    }

    ownTaskRef.current = true;
    setComposing(true);
    setProgress(null); // 清掉上一次完成/取消的进度快照
    setProgressOpen(true);
    const poll = setInterval(async () => {
      try {
        const st = await window.viewPoint.composeProgressStatus();
        setProgress(st);
      } catch {
        // ignore
      }
    }, 500);
    try {
      const res = await window.viewPoint.composePartVideoEx({
        preparedId: c.preparedId,
        partNumber,
        segments: composeItems,
        backgroundMusicPath: c.composeAudioSettings.backgroundMusicPath || undefined,
        backgroundMusicVolume: c.composeAudioSettings.backgroundMusicVolume,
        originalClipVolume: c.composeAudioSettings.originalClipVolume,
        vocalIsolationMix: c.composeAudioSettings.vocalIsolationMix,
        watermarkText: c.composeAudioSettings.watermarkEnabled && c.composeAudioSettings.watermarkText?.trim()
          ? c.composeAudioSettings.watermarkText.trim()
          : undefined,
        watermarkOpacity: c.composeAudioSettings.watermarkOpacity,
        watermarkFontSize: c.composeAudioSettings.watermarkFontSize,
        forcedAspectRatio: c.composeAudioSettings.forcedAspectRatio,
        videoBitrateKbps: c.composeAudioSettings.finalVideoBitrateKbps,
      });
      const version = Date.now();
      if (c.composeAudioSettings.watermarkEnabled && c.composeAudioSettings.watermarkText?.trim()) {
        dispatch(
          addWatermarkHistory({
            text: c.composeAudioSettings.watermarkText.trim(),
            opacity: c.composeAudioSettings.watermarkOpacity,
            fontSize: c.composeAudioSettings.watermarkFontSize,
          }),
        );
      }
      dispatch(
        setFinalPart({
          partNumber,
          outputPath: res.outputPath,
          finalUrl: `${res.finalUrl}${res.finalUrl.includes('?') ? '&' : '?'}v=${version}`,
        }),
      );
      message.success(`Part ${partNumber} 成片完成`);
      return {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 取消导致的 reject：提示并向上返回 cancelled，批量入口收到后停止后续 Part
      if (/cancel/i.test(msg) || msg.includes('取消')) {
        message.warning('合成已取消');
        return { cancelled: true };
      }
      message.error(msg);
    } finally {
      clearInterval(poll);
      ownTaskRef.current = false;
      setComposing(false);
      setProgressOpen(false);
    }
  };

  const exportAll = async () => {
    const items = parts
      .map((p) => {
        const pn = Number(p.part_number);
        const fin = c.finalParts[String(pn)];
        if (!fin?.outputPath) return null;
        return {
          outputPath: fin.outputPath,
          fileName: `${(p.part_title || p.content_title || `part_${pn}`).replace(/[\\/:*?"<>|]/g, '_')}.mp4`,
        };
      })
      .filter(Boolean) as Array<{ outputPath: string; fileName: string }>;
    if (!items.length) {
      message.error('没有可导出的成片');
      return;
    }
    // 同名文件在目标文件夹会被覆盖，导出前明确提示
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const it of items) {
      if (seen.has(it.fileName)) dupes.add(it.fileName);
      seen.add(it.fileName);
    }
    if (dupes.size) {
      message.warning(`存在同名文件（${[...dupes].join('、')}），导出时将互相覆盖`);
    }
    try {
      const res = await window.viewPoint.exportAllVideos({ items });
      if (!res.canceled) message.success(res.dir ? `已导出成片到：${res.dir}` : '已导出成片到所选文件夹');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const bgmMissing = !c.composeAudioSettings.backgroundMusicPath;

  return (
    <Card
      title="合成成片视频"
      extra={
        <Space>
          <Button onClick={() => setBgmOpen(true)}>背景音乐设置</Button>
          <Button onClick={() => setWmOpen(true)}>水印设置</Button>
          <Button
            type="primary"
            loading={composing}
            onClick={async () => {
              for (const part of parts) {
                const r = await composePart(Number(part.part_number), part);
                // 用户取消：停止后续 Part，不再重开进度弹窗
                if (r?.cancelled) break;
              }
            }}
          >
            一键合成全部成品
          </Button>
          <Button disabled={composing} onClick={exportAll}>一键导出全部作品</Button>
        </Space>
      }
    >
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Space>
          <Text>强制比例</Text>
          <Select
            style={{ width: 120 }}
            value={c.composeAudioSettings.forcedAspectRatio}
            onChange={(v) => dispatch(setComposeAudioSettings({ forcedAspectRatio: v }))}
            options={['source', '16:9', '4:3', '9:16', '3:4'].map((x) => ({
              label: x === 'source' ? '原比例' : x,
              value: x,
            }))}
          />
        </Space>
        {parts.map((part) => {
          const pn = Number(part.part_number);
          const fin = c.finalParts[String(pn)];
          const entries = getPartSegmentEntries(part);
          return (
            <Card
              key={pn}
              size="small"
              title={
                <Space>
                  {part.part_title || part.content_title || `Part ${pn}`}
                  {fin?.outputPath ? <Tag color="green">已合成成品</Tag> : null}
                </Space>
              }
              extra={
                <Button size="small" type="primary" loading={composing} onClick={() => composePart(pn, part)}>
                  合成该 Part
                </Button>
              }
            >
              <Space direction="vertical" style={{ width: '100%' }}>
                {entries.map((s, idx) => {
                  const key = segmentKey(pn, idx);
                  const seg = c.segments[key];
                  const kind = normalizeSegmentComposeKind(s.type, s);
                  return (
                    <Card key={key} size="small" type="inner"
                      title={
                        <Space>
                          片段 {String(idx + 1).padStart(2, '0')}
                          <Tag color={kind === 'commentary' ? 'purple' : 'blue'}>
                            {kind === 'commentary' ? '解说' : '原片'}
                          </Tag>
                        </Space>
                      }
                      extra={
                        kind === 'original_clip' ? (
                          <Space>
                            <Button
                              size="small"
                              loading={previewingVocalKey === key}
                              disabled={!seg?.outputPath}
                              onClick={async () => {
                                if (!seg?.outputPath) return;
                                setPreviewingVocalKey(key);
                                try {
                                  const res = await window.viewPoint.previewVocalIsolation({
                                    inputVideoPath: seg.outputPath,
                                    vocalIsolationMix: c.composeAudioSettings.vocalIsolationMix,
                                  });
                                  setVocalPreview({
                                    url: res.previewUrl,
                                    title: `预览去背景音 · Part ${pn} / 片段 ${idx + 1}`,
                                  });
                                } catch (err) {
                                  message.error(err instanceof Error ? err.message : String(err));
                                } finally {
                                  setPreviewingVocalKey('');
                                }
                              }}
                            >
                              预览去背景音
                            </Button>
                            <Tooltip
                              title={bgmMissing ? '未选择背景音乐时该开关无效：人声分离仅在混入 BGM 时生效' : undefined}
                            >
                              <Switch
                                size="small"
                                disabled={bgmMissing}
                                checkedChildren="去背景音"
                                unCheckedChildren="保留背景音"
                                checked={!bgmMissing && (seg?.removeBackgroundAudio ?? false)}
                                onChange={(v) =>
                                  dispatch(
                                    patchSegment({
                                      key,
                                      patch: { removeBackgroundAudio: v },
                                      invalidateDownstream: false,
                                    }),
                                  )
                                }
                              />
                            </Tooltip>
                          </Space>
                        ) : null
                      }
                    >
                      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                        <div style={{ flex: '0 0 320px', width: 320, minWidth: 260 }}>
                          {seg?.segmentUrl ? (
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
                              第 2 步裁剪后可预览片段
                            </div>
                          )}
                        </div>
                        <div style={{ flex: '1 1 320px', minWidth: 280 }}>
                          <Text type="secondary">{s.description || s.voiceover || ''}</Text>
                        </div>
                      </div>
                    </Card>
                  );
                })}
                {fin?.finalUrl ? (
                  <PreviewVideo src={fin.finalUrl} height={320} />
                ) : null}
              </Space>
            </Card>
          );
        })}
      </Space>

      <Modal open={progressOpen} title="合成进度" footer={null} closable={false} maskClosable={false}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Progress percent={Math.round((progress?.ratio || 0) * 100)} status="active" />
          <Text>{progress?.step || '处理中…'} {progress?.status}</Text>
          <Button
            danger
            onClick={async () => {
              try {
                const res = await window.viewPoint.composeProgressCancel();
                if (res.ok) message.warning('已请求取消');
                else message.info('当前没有进行中的合成任务');
              } catch (err) {
                message.error(err instanceof Error ? err.message : String(err));
              }
              setProgressOpen(false);
            }}
          >
            取消任务
          </Button>
        </Space>
      </Modal>

      <Modal
        open={Boolean(vocalPreview)}
        title={vocalPreview?.title || '预览去背景音'}
        footer={null}
        onCancel={() => setVocalPreview(null)}
        width={640}
        destroyOnClose
      >
        {vocalPreview?.url ? (
          <PreviewVideo src={vocalPreview.url} height={360} autoPlay />
        ) : null}
      </Modal>

      <Modal open={bgmOpen} title="背景音乐设置" onCancel={() => setBgmOpen(false)} onOk={() => setBgmOpen(false)} width={640}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Space>
            <Button
              onClick={async () => {
                const res = await window.viewPoint.pickAudioFile();
                if (res.canceled || !res.filePath) return;
                dispatch(
                  setComposeAudioSettings({
                    backgroundMusicPath: res.filePath,
                    backgroundMusicUrl: res.previewUrl || '',
                  }),
                );
              }}
            >
              选择背景音乐
            </Button>
            <Button onClick={() => dispatch(setComposeAudioSettings({ backgroundMusicPath: '', backgroundMusicUrl: '' }))}>
              清除
            </Button>
            <Text type="secondary">{c.composeAudioSettings.backgroundMusicPath || '未选择'}</Text>
          </Space>
          <Space>
            <Text>BGM 音量</Text>
            <Slider
              style={{ width: 180 }}
              min={0}
              max={1}
              step={0.01}
              value={c.composeAudioSettings.backgroundMusicVolume}
              onChange={(v) => dispatch(setComposeAudioSettings({ backgroundMusicVolume: v }))}
            />
            <Text>原片音量</Text>
            <Slider
              style={{ width: 180 }}
              min={0}
              max={1}
              step={0.01}
              value={c.composeAudioSettings.originalClipVolume}
              onChange={(v) => dispatch(setComposeAudioSettings({ originalClipVolume: v }))}
            />
          </Space>
          <Space>
            <Text>人声保留强度</Text>
            <Slider
              style={{ width: 180 }}
              min={0}
              max={1}
              step={0.01}
              value={c.composeAudioSettings.vocalIsolationMix}
              onChange={(v) => dispatch(setComposeAudioSettings({ vocalIsolationMix: v }))}
              tooltip={{ formatter: (v) => `${Number(v ?? 0).toFixed(2)}` }}
            />
            <Text type="secondary">{c.composeAudioSettings.vocalIsolationMix.toFixed(2)}</Text>
          </Space>
          <Text type="secondary">启用背景音乐后，原片段可按开关处理人声再混音；人声保留强度越高，原片人声越清晰、背景音去除越弱。</Text>
        </Space>
      </Modal>

      <Modal open={wmOpen} title="水印设置" onCancel={() => setWmOpen(false)} onOk={() => setWmOpen(false)} width={560}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Space>
            <Text>启用水印</Text>
            <Switch
              checked={c.composeAudioSettings.watermarkEnabled}
              onChange={(v) => dispatch(setComposeAudioSettings({ watermarkEnabled: v }))}
            />
          </Space>
          <Input.TextArea
            rows={2}
            maxLength={200}
            showCount
            placeholder="例如：@你的账号 · 仅供学习交流"
            value={c.composeAudioSettings.watermarkText}
            onChange={(e) => dispatch(setComposeAudioSettings({ watermarkText: e.target.value }))}
          />
          <Space>
            <Text>不透明度</Text>
            <Slider
              style={{ width: 160 }}
              min={0.06}
              max={0.45}
              step={0.01}
              value={c.composeAudioSettings.watermarkOpacity}
              onChange={(v) => dispatch(setComposeAudioSettings({ watermarkOpacity: v }))}
            />
            <Text>字号</Text>
            <Slider
              style={{ width: 120 }}
              min={12}
              max={96}
              value={c.composeAudioSettings.watermarkFontSize}
              onChange={(v) => dispatch(setComposeAudioSettings({ watermarkFontSize: v }))}
            />
          </Space>
          {c.watermarkHistory.length ? (
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text type="secondary">历史配置（点击套用，已自动去重）</Text>
              <Space wrap>
                {c.watermarkHistory.map((h, i) => (
                  <Tag
                    key={`${h.text}__${h.opacity}__${h.fontSize}`}
                    closable
                    onClose={(e) => {
                      e.preventDefault();
                      dispatch(removeWatermarkHistory(i));
                    }}
                    style={{ cursor: 'pointer', userSelect: 'none' }}
                    onClick={() =>
                      dispatch(
                        setComposeAudioSettings({
                          watermarkText: h.text,
                          watermarkOpacity: h.opacity,
                          watermarkFontSize: h.fontSize,
                          watermarkEnabled: true,
                        }),
                      )
                    }
                  >
                    {h.text.length > 10 ? `${h.text.slice(0, 10)}…` : h.text} · {h.opacity.toFixed(2)} · {h.fontSize}px
                  </Tag>
                ))}
              </Space>
            </Space>
          ) : null}
        </Space>
      </Modal>
    </Card>
  );
}
