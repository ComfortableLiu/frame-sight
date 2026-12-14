import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, ColorPicker, InputNumber, Modal, Space, Switch, Typography } from 'antd';
import { useDispatch, useSelector } from 'react-redux';
import {
  selectCommentary,
  setSubtitleSettings,
} from '../../store/commentarySlice.js';
import type { SubtitleSettings } from '../../store/commentarySlice.js';

const { Text, Paragraph } = Typography;

// 主进程烧字幕时 force_style 的 FontSize = Math.round(fontSize * 1.5)
// （见 apps/desktop/src/commentary-video.service.ts），预览 CSS 字号必须按同一倍率还原
const FONT_SIZE_BURN_RATIO = 1.5;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

interface SubtitleStyleModalProps {
  open: boolean;
  onClose: () => void;
  /** 样例视频 URL（local-media://），为空时预览区显示空态文案 */
  previewUrl: string;
  /** 预览字幕文本（第一条解说台词，已截断） */
  previewText: string;
}

/** 预览区几何量：缩放比、绘制区高度、绘制区相对容器顶部的偏移、字幕框高度 */
interface PreviewGeom {
  s: number;
  drawH: number;
  offsetY: number;
  overlayH: number;
}

export function SubtitleStyleModal(props: SubtitleStyleModalProps): JSX.Element {
  return (
    <Modal
      open={props.open}
      title="字幕样式与位置"
      onCancel={props.onClose}
      footer={null}
      width={960}
      destroyOnClose
    >
      {/* destroyOnClose 保证每次打开都是全新 draft/几何状态 */}
      <ModalBody {...props} />
    </Modal>
  );
}

function ModalBody({ onClose, previewUrl, previewText }: SubtitleStyleModalProps): JSX.Element {
  const dispatch = useDispatch();
  const { message } = App.useApp();
  const saved = useSelector(selectCommentary).subtitleSettings;

  const [draft, setDraft] = useState<SubtitleSettings>({ ...saved });
  const [videoMeta, setVideoMeta] = useState<{ width: number; height: number } | null>(null);
  const [scale, setScale] = useState(0);
  const [overlayTop, setOverlayTop] = useState(0);
  // 顶部实时展示的 MarginV：拖拽时随 top 实时刷新，手动输入时跟随输入值
  const [currentMarginV, setCurrentMarginV] = useState(saved.marginV);

  const wrapRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const geomRef = useRef<PreviewGeom | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  // 预览文字样式：字号 = fontSize * 1.5（烧录倍率）* 预览缩放比；描边宽度 = outlineSize * 缩放比
  const previewTextStyle = useMemo(() => {
    const s = scale > 0 ? scale : 1;
    const fontSize = Math.max(8, draft.fontSize * FONT_SIZE_BURN_RATIO * s);
    const n = draft.outlineEnabled ? Math.max(0, Math.round(draft.outlineSize * s)) : 0;
    const textShadow =
      n > 0
        ? [
            [-n, -n], [-n, 0], [-n, n],
            [0, -n], [0, n],
            [n, -n], [n, 0], [n, n],
          ]
            .map(([dx, dy]) => `${dx}px ${dy}px 0 ${draft.outlineColor}`)
            .join(',')
        : 'none';
    return {
      fontFamily: 'Arial, "Helvetica Neue", Helvetica, sans-serif',
      fontSize,
      color: draft.fontColor,
      fontWeight: draft.bold ? 700 : 400,
      textShadow,
      // 贴近 ASS 默认行高，避免预览高度与烧录高度不一致造成纵向偏差
      lineHeight: 1,
    } as React.CSSProperties;
  }, [draft, scale]);

  // 第 1 阶段：容器尺寸 + 视频原始分辨率 → 预览缩放比 s = min(wrapW/vw, wrapH/vh)
  useEffect(() => {
    if (!previewUrl) return;
    if (!videoMeta?.width || !videoMeta?.height) return;
    const raf = requestAnimationFrame(() => {
      const wrapEl = wrapRef.current;
      if (!wrapEl) return;
      const wrapRect = wrapEl.getBoundingClientRect();
      setScale(Math.min(wrapRect.width / videoMeta.width, wrapRect.height / videoMeta.height));
    });
    return () => cancelAnimationFrame(raf);
  }, [previewUrl, videoMeta]);

  // 第 2 阶段：缩放比稳定后，由当前 marginV 反算字幕框 top
  // top = drawH - marginV*s - overlayH + offsetY，clamp 到绘制区 [offsetY, offsetY+drawH-overlayH]
  // 依赖含字号/描边等影响字幕框高度的字段，样式变化后按同一 marginV 重新落位
  useEffect(() => {
    if (!previewUrl) return;
    if (!videoMeta?.width || !videoMeta?.height || scale <= 0) return;
    const raf = requestAnimationFrame(() => {
      const wrapEl = wrapRef.current;
      const overlayEl = overlayRef.current;
      if (!wrapEl || !overlayEl) return;
      const wrapH = wrapEl.getBoundingClientRect().height;
      const overlayH = overlayEl.getBoundingClientRect().height;
      const drawH = videoMeta.height * scale;
      const offsetY = (wrapH - drawH) / 2;
      geomRef.current = { s: scale, drawH, offsetY, overlayH };
      const nextTop = clamp(
        drawH - draft.marginV * scale - overlayH + offsetY,
        offsetY,
        offsetY + drawH - overlayH,
      );
      setOverlayTop(nextTop);
      setCurrentMarginV(draft.marginV);
    });
    return () => cancelAnimationFrame(raf);
  }, [
    previewUrl,
    videoMeta,
    scale,
    draft.marginV,
    draft.fontSize,
    draft.bold,
    draft.outlineEnabled,
    draft.outlineSize,
  ]);

  // 组件卸载时清理可能残留的拖拽监听
  useEffect(() => () => dragCleanupRef.current?.(), []);

  /** 由字幕框 top 反推 MarginV（视频像素坐标），几何未就绪时返回 null */
  const marginVFromTop = (top: number): number | null => {
    const geom = geomRef.current;
    if (!geom || !videoMeta) return null;
    const overlayBottomInDraw = top + geom.overlayH - geom.offsetY;
    return clamp(Math.round((geom.drawH - overlayBottomInDraw) / geom.s), 0, videoMeta.height);
  };

  const startDrag = (e: React.MouseEvent<HTMLDivElement>) => {
    // 只允许上下拖拽；在输入控件上按下时不触发
    const target = e.target as HTMLElement | null;
    if (target && (target.closest('textarea') || target.closest('input'))) return;
    const wrapEl = wrapRef.current;
    const overlayEl = overlayRef.current;
    if (!wrapEl || !overlayEl || !videoMeta || scale <= 0) return;

    // 拖拽起点刷新一次几何量（字幕框高度可能随样式刚变过）
    const wrapH = wrapEl.getBoundingClientRect().height;
    const overlayH = overlayEl.getBoundingClientRect().height;
    const drawH = videoMeta.height * scale;
    const offsetY = (wrapH - drawH) / 2;
    geomRef.current = { s: scale, drawH, offsetY, overlayH };
    const minTop = offsetY;
    const maxTop = offsetY + drawH - overlayH;
    const startY = e.clientY;
    const startTop = overlayTop;

    const onMove = (ev: MouseEvent) => {
      const nextTop = clamp(startTop + (ev.clientY - startY), minTop, maxTop);
      setOverlayTop(nextTop);
      const mv = marginVFromTop(nextTop);
      if (mv != null) setCurrentMarginV(mv);
    };
    const onUp = (ev: MouseEvent) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      dragCleanupRef.current = null;
      // 松手时把最终位置换算回 marginV 提交进 draft，与手动输入入口保持同一份数据源
      const nextTop = clamp(startTop + (ev.clientY - startY), minTop, maxTop);
      const mv = marginVFromTop(nextTop);
      if (mv != null) setDraft((prev) => ({ ...prev, marginV: mv }));
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    dragCleanupRef.current = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  };

  const handleSave = () => {
    // 优先用当前预览 top 换算 marginV（用户拖拽过但未触发 draft 同步的兜底）；几何不可用时用手动输入值
    const mv = marginVFromTop(overlayTop);
    const marginV = mv != null ? mv : Math.max(0, Math.round(draft.marginV));
    dispatch(setSubtitleSettings({ ...draft, marginV }));
    message.success('字幕样式与位置已保存，相关片段可「仅重烧字幕」生效');
    onClose();
  };

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Paragraph type="secondary" style={{ marginBottom: 0 }}>
        拖动预览中的字幕调整上下位置，下方可调整样式；保存后相关片段可「仅重烧字幕」生效。
        当前 MarginV：{Math.round(currentMarginV)}px
      </Paragraph>

      <div ref={wrapRef} style={{ position: 'relative', width: '100%', height: 420, background: '#000' }}>
        {previewUrl ? (
          <>
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <video
              ref={videoRef}
              src={previewUrl}
              muted
              autoPlay
              loop
              playsInline
              controls={false}
              style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
              onLoadedMetadata={() => {
                const v = videoRef.current;
                if (!v?.videoWidth || !v?.videoHeight) return;
                setVideoMeta({ width: v.videoWidth, height: v.videoHeight });
              }}
            />
            <div
              ref={overlayRef}
              onMouseDown={startDrag}
              style={{
                position: 'absolute',
                left: '50%',
                transform: 'translateX(-50%)',
                top: overlayTop,
                maxWidth: '92%',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'ns-resize',
                boxSizing: 'border-box',
              }}
            >
              <div
                style={{
                  ...previewTextStyle,
                  whiteSpace: 'pre-wrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  textAlign: 'center',
                  userSelect: 'none',
                  // 仅用于可视化拖拽范围，outline 不占盒模型尺寸，不影响高度换算
                  outline: '1px dashed rgba(255,255,255,0.45)',
                  outlineOffset: 2,
                }}
              >
                {previewText || '字幕预览示例'}
              </div>
            </div>
          </>
        ) : (
          <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Text type="secondary">请先在第 2 步完成裁剪，以获得预览视频</Text>
          </div>
        )}
      </div>

      <Space wrap size={12}>
        <Space direction="vertical" size={4}>
          <Text type="secondary">字号</Text>
          <InputNumber
            min={10}
            max={120}
            value={draft.fontSize}
            onChange={(v) => setDraft((prev) => ({ ...prev, fontSize: Number(v) || 28 }))}
          />
        </Space>
        <Space direction="vertical" size={4}>
          <Text type="secondary">MarginV</Text>
          <InputNumber
            min={0}
            max={videoMeta?.height ?? 4000}
            value={Math.round(currentMarginV)}
            onChange={(v) => {
              const mv = Math.max(0, Number(v) || 0);
              setCurrentMarginV(mv);
              setDraft((prev) => ({ ...prev, marginV: mv }));
            }}
          />
        </Space>
        <Space direction="vertical" size={4}>
          <Text type="secondary">字色</Text>
          <ColorPicker
            value={draft.fontColor}
            onChange={(c) => setDraft((prev) => ({ ...prev, fontColor: c.toHexString() }))}
          />
        </Space>
        <Space direction="vertical" size={4}>
          <Text type="secondary">加粗</Text>
          <Switch checked={draft.bold} onChange={(v) => setDraft((prev) => ({ ...prev, bold: v }))} />
        </Space>
        <Space direction="vertical" size={4}>
          <Text type="secondary">描边</Text>
          <Switch
            checked={draft.outlineEnabled}
            onChange={(v) => setDraft((prev) => ({ ...prev, outlineEnabled: v }))}
          />
        </Space>
        <Space direction="vertical" size={4} style={{ opacity: draft.outlineEnabled ? 1 : 0.5 }}>
          <Text type="secondary">描边粗细</Text>
          <InputNumber
            min={0}
            max={20}
            disabled={!draft.outlineEnabled}
            value={draft.outlineSize}
            onChange={(v) => setDraft((prev) => ({ ...prev, outlineSize: Number(v) || 0 }))}
          />
        </Space>
        <Space direction="vertical" size={4} style={{ opacity: draft.outlineEnabled ? 1 : 0.5 }}>
          <Text type="secondary">描边色</Text>
          <ColorPicker
            disabled={!draft.outlineEnabled}
            value={draft.outlineColor}
            onChange={(c) => setDraft((prev) => ({ ...prev, outlineColor: c.toHexString() }))}
          />
        </Space>
      </Space>

      <Space>
        <Button type="primary" onClick={handleSave}>保存字幕样式与位置</Button>
        <Button onClick={onClose}>取消</Button>
      </Space>
    </Space>
  );
}
