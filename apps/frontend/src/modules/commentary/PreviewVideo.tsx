import { useEffect, useState } from 'react';
import type { CSSProperties, Ref, SyntheticEvent } from 'react';

export interface PreviewVideoProps {
  /** 视频地址 */
  src: string;
  /** 期望的最大高度（像素），默认 260 */
  height?: number;
  /** 是否显示原生控制条，默认 true */
  controls?: boolean;
  autoPlay?: boolean;
  muted?: boolean;
  loop?: boolean;
  playsInline?: boolean;
  /** 元数据加载完成回调（内部骨架态处理后会继续透传） */
  onLoadedMetadata?: (e: SyntheticEvent<HTMLVideoElement>) => void;
  /** 透传 video 元素引用（seek 等联动场景使用） */
  videoRef?: Ref<HTMLVideoElement>;
}

/**
 * 解说模式共享视频预览组件。
 * video 元素不强制 width:100%，而是按固有宽高比等比缩放到约束内，
 * 元素尺寸 = 实际画面尺寸，居中显示，不再出现整条黑边。
 */
export function PreviewVideo({
  src,
  height = 260,
  controls = true,
  autoPlay,
  muted,
  loop,
  playsInline,
  onLoadedMetadata,
  videoRef,
}: PreviewVideoProps) {
  // 元数据未加载完成前显示骨架占位，避免列表型预览加载时页面跳动
  const [loaded, setLoaded] = useState(false);

  // 切换视频源后重新进入加载态
  useEffect(() => {
    setLoaded(false);
  }, [src]);

  const handleLoadedMetadata = (e: SyntheticEvent<HTMLVideoElement>) => {
    setLoaded(true);
    onLoadedMetadata?.(e);
  };

  const wrapStyle: CSSProperties = {
    display: 'flex',
    justifyContent: 'center',
    width: '100%',
    ...(loaded
      ? {}
      : { minHeight: height, alignItems: 'center', background: '#f5f5f5', borderRadius: 8 }),
  };

  return (
    <div style={wrapStyle}>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <video
        ref={videoRef}
        src={src}
        controls={controls}
        autoPlay={autoPlay}
        muted={muted}
        loop={loop}
        playsInline={playsInline}
        onLoadedMetadata={handleLoadedMetadata}
        style={{
          display: 'block',
          maxWidth: '100%',
          maxHeight: height,
          width: 'auto',
          height: 'auto',
          background: '#000',
          borderRadius: 8,
        }}
      />
    </div>
  );
}
