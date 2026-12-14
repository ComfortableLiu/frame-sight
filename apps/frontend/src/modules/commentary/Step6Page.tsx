import { useEffect, useMemo, useState } from 'react';
import {
  App,
  Card,
  Button,
  Space,
  Typography,
  Input,
  Slider,
  Switch,
  Select,
  ColorPicker,
} from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  selectScriptParts,
  setStep6Config,
  setStep6Output,
  upsertStep6Preset,
  removeStep6Preset,
  setStep6SelectedPresetId,
} from '../../store/commentarySlice.js';
import type { Step6TextItem } from '../../store/commentarySlice.js';

const { Text } = Typography;
const PREVIEW_W = 320;

export function Step6Page(): JSX.Element {
  const dispatch = useDispatch();
  const c = useSelector(selectCommentary);
  const parts = useSelector(selectScriptParts);
  const [selectedId, setSelectedId] = useState('');
  const [composing, setComposing] = useState(false);
  const [presetAlias, setPresetAlias] = useState('');
  const [fonts, setFonts] = useState<Array<{ id: string; alias: string; filePath: string; previewUrl?: string }>>([]);
  // 成片实际分辨率：非竖屏模式下用于推导预览缩放比例
  const [videoMeta, setVideoMeta] = useState<{ width: number; height: number } | null>(null);
  // 拖拽期间的临时位置：pointermove 只更新本地 state，pointerup 才落 store
  const [dragPos, setDragPos] = useState<{ id: string; xPercent: number; yPercent: number } | null>(null);
  const { message } = App.useApp();

  const config = c.step6Configs['1'] || {
    coverImagePath: '',
    coverImageUrl: '',
    forcePortrait: true,
    texts: [] as Step6TextItem[],
  };
  const part1 = parts[0];
  const final1 = c.finalParts['1'];
  const canCompose = Boolean(final1?.outputPath);
  const forcePortrait = config.forcePortrait !== false;

  useEffect(() => {
    window.viewPoint.listCustomFonts().then((res) => {
      setFonts(res.items || []);
    }).catch(() => undefined);
  }, []);

  const fontOptions = useMemo(
    () => fonts.map((f) => ({ label: f.alias, value: f.id })),
    [fonts],
  );
  const fontPathById = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of fonts) m.set(f.id, f.filePath);
    return m;
  }, [fonts]);

  // 预览用真实字体渲染：为配置里用到的字体按 id 注入 @font-face（src 用 local-media 协议的 previewUrl）。
  // 未加载完成的字体由 font-display:swap + 系统字体回退兜底。
  const previewFontFaces = useMemo(() => {
    const used = new Set(config.texts.map((t) => t.fontFamily));
    return fonts
      .filter((f) => f.previewUrl && used.has(f.id))
      .map((f) => `@font-face{font-family:'${f.id}';src:url('${f.previewUrl}');font-display:swap;}`)
      .join('');
  }, [fonts, config.texts]);
  // 预览文字的 fontFamily：已注入的自定义字体用 id 作为字体名，否则回退系统字体
  const previewFontFamily = (fontId: string): string => {
    const f = fonts.find((x) => x.id === fontId);
    if (f?.previewUrl) return `'${f.id}',"PingFang SC","Microsoft YaHei",sans-serif`;
    return '"PingFang SC","Microsoft YaHei",sans-serif';
  };

  const applyConfig = (patch: Partial<typeof config>) => {
    dispatch(setStep6Config({ partNumber: 1, patch }));
  };

  const videoRatio = videoMeta ? videoMeta.width / videoMeta.height : 16 / 9;
  const containerH = forcePortrait ? (PREVIEW_W * 16) / 9 : PREVIEW_W / (videoRatio || 16 / 9);
  // 预览缩放：竖屏画布固定 1080 宽；非竖屏用成片实际宽度（与主进程画布一致）
  const scale = PREVIEW_W / (forcePortrait ? 1080 : videoMeta?.width || 1080);

  const selected = config.texts.find((t) => t.id === selectedId);

  const addText = (centered: boolean) => {
    const item: Step6TextItem = {
      id: `t_${Date.now()}`,
      text: '输入文字',
      fontSize: 42,
      color: '#FFFFFF',
      outlineColor: '#000000',
      outlineWidth: 0,
      bold: false,
      xPercent: centered ? 50 : 18,
      yPercent: centered ? 50 : 18,
      fontFamily: fonts[0]?.id || 'system',
    };
    applyConfig({ texts: [...config.texts, item] });
    setSelectedId(item.id);
  };

  const compose = async () => {
    if (!final1?.outputPath) {
      message.error('请先在第五步生成该短视频');
      return;
    }
    setComposing(true);
    try {
      const res = await window.viewPoint.composeCoverVideo({
        inputPath: final1.outputPath,
        coverImagePath: config.coverImagePath || undefined,
        forcePortrait,
        videoBitrateKbps: c.composeAudioSettings.finalVideoBitrateKbps,
        texts: config.texts.map((t) => ({
          ...t,
          text: t.text.replace(/\s+/g, ' ').trim(),
          fontFamily: fontPathById.get(t.fontFamily) || t.fontFamily,
        })),
      });
      dispatch(setStep6Output({ partNumber: 1, outputPath: res.outputPath, finalUrl: res.finalUrl }));
      message.success('第六步合成完成');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setComposing(false);
    }
  };

  return (
    <Card
      title="文字与封面合成"      extra={
        <Space>
          <Button type="primary" loading={composing} disabled={!canCompose} onClick={compose}>
            合成第六步成品
          </Button>
          <Button
            disabled={!c.step6Outputs['1']?.outputPath}
            onClick={async () => {
              const out = c.step6Outputs['1'];
              if (!out) return;
              try {
                const res = await window.viewPoint.exportPartVideo({
                  outputPath: out.outputPath,
                  defaultFileName: 'part_1_cover.mp4',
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
      {/* 注入配置中实际用到的自定义字体，让预览文字以真实字体渲染 */}
      {previewFontFaces ? <style>{previewFontFaces}</style> : null}
      <Space size={24} align="start" wrap>
        <div
          style={{
            width: PREVIEW_W,
            height: containerH,
            background: '#000',
            position: 'relative',
            overflow: 'hidden',
            borderRadius: 8,
          }}
        >
          {final1?.finalUrl ? (
            <video
              src={final1.finalUrl}
              muted
              playsInline
              style={{ width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }}
              onLoadedData={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth && v.videoHeight) setVideoMeta({ width: v.videoWidth, height: v.videoHeight });
                v.currentTime = 0.06;
                v.pause();
              }}
            />
          ) : (
            <div style={{ color: '#666', padding: 24, fontSize: 12 }}>请先完成第五步</div>
          )}
          {config.texts.map((t) => {
            const fontSize = Math.max(1, Math.round(t.fontSize * scale));
            const eff = dragPos && dragPos.id === t.id ? dragPos : t;
            return (
              <div
                key={t.id}
                onClick={() => setSelectedId(t.id)}
                onPointerDown={(e) => {
                  setSelectedId(t.id);
                  const target = e.currentTarget;
                  const parent = target.parentElement;
                  if (!parent) return;
                  const parentRect = parent.getBoundingClientRect();
                  const rect = target.getBoundingClientRect();
                  const offsetX = e.clientX - rect.left;
                  const offsetY = e.clientY - rect.top;
                  target.setPointerCapture(e.pointerId);
                  const onMove = (ev: PointerEvent) => {
                    const x = ev.clientX - parentRect.left - offsetX;
                    const y = ev.clientY - parentRect.top - offsetY;
                    // 与主进程 x=(W-text_w)*xp 语义一致：按文字左上角反算比例，钳到 [0,100]
                    const xPercent = Math.min(100, Math.max(0, (x / Math.max(1, parentRect.width - rect.width)) * 100));
                    const yPercent = Math.min(100, Math.max(0, (y / Math.max(1, parentRect.height - rect.height)) * 100));
                    setDragPos({ id: t.id, xPercent, yPercent });
                  };
                  const onUp = (ev: PointerEvent) => {
                    const x = ev.clientX - parentRect.left - offsetX;
                    const y = ev.clientY - parentRect.top - offsetY;
                    const xPercent = Math.min(100, Math.max(0, (x / Math.max(1, parentRect.width - rect.width)) * 100));
                    const yPercent = Math.min(100, Math.max(0, (y / Math.max(1, parentRect.height - rect.height)) * 100));
                    // 拖拽结束才落 store
                    applyConfig({
                      texts: config.texts.map((item) =>
                        item.id === t.id ? { ...item, xPercent, yPercent } : item,
                      ),
                    });
                    setDragPos(null);
                    target.releasePointerCapture(e.pointerId);
                    window.removeEventListener('pointermove', onMove);
                    window.removeEventListener('pointerup', onUp);
                  };
                  window.addEventListener('pointermove', onMove);
                  window.addEventListener('pointerup', onUp);
                }}
                style={{
                  position: 'absolute',
                  left: `${eff.xPercent}%`,
                  top: `${eff.yPercent}%`,
                  // translate(-x%, -y%) 按自身尺寸回退，与 (W-text_w)*xp 数学等价
                  transform: `translate(-${eff.xPercent}%, -${eff.yPercent}%)`,
                  color: t.color,
                  fontSize,
                  fontWeight: t.bold ? 700 : 400,
                  WebkitTextStroke: t.outlineWidth > 0 ? `${Math.max(0.5, t.outlineWidth * scale)}px ${t.outlineColor}` : undefined,
                  paintOrder: 'stroke fill',
                  whiteSpace: 'nowrap',
                  outline: selectedId === t.id ? '1px dashed #fff' : undefined,
                  outlineOffset: 4,
                  cursor: 'move',
                  userSelect: 'none',
                  fontFamily: previewFontFamily(t.fontFamily),
                }}
              >
                {t.text}
              </div>
            );
          })}
        </div>

        <Space direction="vertical" style={{ minWidth: 360 }} size={12}>
          <Space>
            <Button onClick={() => addText(true)}>添加居中文字</Button>
            <Button onClick={() => addText(false)}>添加文字</Button>
            <Button
              onClick={async () => {
                const res = await window.viewPoint.pickImageFile();
                if (res.canceled || !res.filePath) return;
                applyConfig({ coverImagePath: res.filePath, coverImageUrl: res.previewUrl || '' });
              }}
            >
              选择封面图
            </Button>
            <Switch
              checkedChildren="强制竖屏"
              unCheckedChildren="原比例"
              checked={forcePortrait}
              onChange={(v) => applyConfig({ forcePortrait: v })}
            />
          </Space>
          {config.coverImagePath ? (
            <Text type="secondary">封面：{config.coverImagePath}</Text>
          ) : null}
          {part1 ? (
            <Text type="secondary">
              标题：{part1.content_title || part1.part_title || '-'}
            </Text>
          ) : null}

          {selected ? (
            <Card size="small" title="编辑文字">
              <Space direction="vertical" style={{ width: '100%' }}>
                <Input
                  value={selected.text}
                  onChange={(e) => {
                    const text = e.target.value.replace(/\n/g, '');
                    applyConfig({
                      texts: config.texts.map((t) => (t.id === selected.id ? { ...t, text } : t)),
                    });
                  }}
                />
                <Select
                  style={{ width: '100%' }}
                  options={fontOptions}
                  value={selected.fontFamily}
                  onChange={(v) =>
                    applyConfig({
                      texts: config.texts.map((t) => (t.id === selected.id ? { ...t, fontFamily: v } : t)),
                    })
                  }
                />
                <Space>
                  <Text>字号</Text>
                  <Slider
                    style={{ width: 140 }}
                    min={12}
                    max={180}
                    value={selected.fontSize}
                    onChange={(v) =>
                      applyConfig({
                        texts: config.texts.map((t) => (t.id === selected.id ? { ...t, fontSize: v } : t)),
                      })
                    }
                  />
                  <Text>描边</Text>
                  <Slider
                    style={{ width: 100 }}
                    min={0}
                    max={12}
                    value={selected.outlineWidth}
                    onChange={(v) =>
                      applyConfig({
                        texts: config.texts.map((t) => (t.id === selected.id ? { ...t, outlineWidth: v } : t)),
                      })
                    }
                  />
                </Space>
                <Space>
                  <ColorPicker
                    value={selected.color}
                    onChange={(col) =>
                      applyConfig({
                        texts: config.texts.map((t) =>
                          t.id === selected.id ? { ...t, color: col.toHexString() } : t,
                        ),
                      })
                    }
                  />
                  <Button
                    size="small"
                    onClick={() =>
                      applyConfig({
                        texts: config.texts.map((t) =>
                          t.id === selected.id ? { ...t, bold: !t.bold } : t,
                        ),
                      })
                    }
                  >
                    {selected.bold ? '取消加粗' : '加粗'}
                  </Button>
                  <Button
                    size="small"
                    danger
                    onClick={() => {
                      applyConfig({ texts: config.texts.filter((t) => t.id !== selected.id) });
                      setSelectedId('');
                    }}
                  >
                    删除
                  </Button>
                </Space>
                <Text type="secondary">当前 X：{Math.round(selected.xPercent)}%，Y：{Math.round(selected.yPercent)}%</Text>
              </Space>
            </Card>
          ) : null}

          <Card size="small" title="预设历史">
            <Space direction="vertical" style={{ width: '100%' }}>
              <Space>
                <Input placeholder="预设别名" value={presetAlias} onChange={(e) => setPresetAlias(e.target.value)} />
                <Button
                  onClick={() => {
                    const alias = presetAlias.trim();
                    if (!alias) {
                      message.warning('请输入别名');
                      return;
                    }
                    // 同名覆盖，避免未选预设时重名堆积
                    const existing = c.step6PresetHistory.find((p) => p.alias === alias);
                    const id = existing?.id || c.step6SelectedPresetId || `p_${Date.now()}`;
                    dispatch(upsertStep6Preset({ id, alias, config }));
                    dispatch(setStep6SelectedPresetId(id));
                    message.success(existing ? '已覆盖同名预设' : '已保存预设');
                  }}
                >
                  保存当前
                </Button>
              </Space>
              <Select
                allowClear
                style={{ width: '100%' }}
                placeholder="选择历史预设"
                value={c.step6SelectedPresetId || undefined}
                options={c.step6PresetHistory.map((p) => ({ label: p.alias, value: p.id }))}
                onChange={(v) => {
                  dispatch(setStep6SelectedPresetId(v || ''));
                  const found = c.step6PresetHistory.find((p) => p.id === v);
                  if (found) applyConfig(found.config);
                }}
              />
              {c.step6SelectedPresetId ? (
                <Button
                  size="small"
                  danger
                  onClick={() => dispatch(removeStep6Preset(c.step6SelectedPresetId))}
                >
                  删除历史
                </Button>
              ) : null}
            </Space>
          </Card>
        </Space>
      </Space>
    </Card>
  );
}
