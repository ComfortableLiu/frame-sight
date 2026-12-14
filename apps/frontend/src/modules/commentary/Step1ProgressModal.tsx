import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Button, Collapse, Empty, Modal, Progress, Space, Spin, Steps, Tag, Typography } from 'antd';
import type { Step1StageStatus } from './commentaryUtils.js';

const { Text, Paragraph } = Typography;

/** 阶段中文名（数组顺序即弹窗内展示顺序） */
const STAGE_DEFS: Array<{ key: string; label: string }> = [
  { key: 'prepare', label: '准备与上传' },
  { key: 'srt', label: '字幕转写（SRT）' },
  { key: 'report', label: '结构化报告' },
  { key: 'plot', label: '剧情拆解' },
  { key: 'hook', label: '抓眼钩子' },
  { key: 'segments', label: '分段脚本生成' },
  { key: 'finalize', label: '钩子合入与时间戳归一' },
];

/** 产物文件名 → 中文显示名 */
const ARTIFACT_LABELS: Record<string, string> = {
  'upload.json': '上传信息',
  'srt.txt': '字幕文稿',
  'report.md': '结构化报告',
  'plot.md': '剧情拆解',
  'hooks.json': '抓眼钩子',
  'script.json': '最终脚本',
};

function artifactLabel(name: string): string {
  if (ARTIFACT_LABELS[name]) return ARTIFACT_LABELS[name];
  const m = name.match(/^script_part_(\d+)\.json$/);
  if (m) return `分段脚本 第 ${Number(m[1])} 段`;
  return name;
}

/** 页面侧维护的阶段视图状态（由 Step1StageEvent 归并而来） */
export interface Step1StageView {
  stage: string;
  status: Step1StageStatus;
  message?: string;
  /** 该阶段已写盘的产物（分段脚本会累积多个） */
  artifactNames: string[];
  startedAt?: number;
  durationMs?: number;
}

/** 产物内容超过 200KB 时截断展示 */
const TRUNCATE_LIMIT = 200 * 1024;

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

function formatDuration(ms?: number): string {
  if (ms == null) return '';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function stepsStatus(s?: Step1StageStatus): 'wait' | 'process' | 'finish' | 'error' {
  switch (s) {
    case 'running':
      return 'process';
    case 'done':
      return 'finish';
    case 'error':
      return 'error';
    case 'skipped':
      return 'finish';
    default:
      return 'wait';
  }
}

/** 单个产物内容：Collapse 展开时才挂载，按需从磁盘读取 */
function ArtifactContent({ preparedId, name }: { preparedId: string; name: string }): JSX.Element {
  const [state, setState] = useState<{
    loading: boolean;
    text: string;
    truncated: boolean;
    error?: string;
  }>({ loading: true, text: '', truncated: false });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await window.viewPoint.readStep1Artifact({ preparedId, name });
        if (cancelled) return;
        const content = res.content ?? '';
        const truncated = content.length > TRUNCATE_LIMIT;
        setState({
          loading: false,
          text: truncated ? content.slice(0, TRUNCATE_LIMIT) : content,
          truncated,
        });
      } catch (e) {
        if (!cancelled) {
          setState({
            loading: false,
            text: '',
            truncated: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [preparedId, name]);

  if (state.loading) return <Spin size="small" />;
  if (state.error) return <Text type="danger">读取失败：{state.error}</Text>;
  return (
    <Space direction="vertical" size={4} style={{ width: '100%' }}>
      {state.truncated ? (
        <Text type="warning" style={{ fontSize: 12 }}>
          内容超过 200KB，仅展示前 200KB
        </Text>
      ) : null}
      <Paragraph
        style={{
          maxHeight: 320,
          overflow: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
          fontFamily: 'monospace',
          fontSize: 12,
          marginBottom: 0,
          background: 'rgba(255,255,255,0.04)',
          padding: 8,
          borderRadius: 6,
        }}
      >
        {state.text}
      </Paragraph>
    </Space>
  );
}

export function Step1ProgressModal(props: {
  open: boolean;
  /** 生成中模式：展示阶段进度与流式文本；否则为回看模式（从磁盘列出产物） */
  running: boolean;
  stages: Step1StageView[];
  streamingText?: string;
  preparedId?: string | null;
  onCancel?: () => void;
  onClose: () => void;
}): JSX.Element {
  const { open, running, stages, streamingText, preparedId, onCancel, onClose } = props;
  const { message } = App.useApp();
  const [artifacts, setArtifacts] = useState<Array<{ name: string; path: string; size: number; mtimeMs: number }> | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);

  const stageMap = useMemo(() => {
    const m = new Map<string, Step1StageView>();
    for (const s of stages) m.set(s.stage, s);
    return m;
  }, [stages]);

  const finishedCount = stages.filter(
    (s) => s.status === 'done' || s.status === 'skipped' || s.status === 'error',
  ).length;
  const percent = Math.round((finishedCount / STAGE_DEFS.length) * 100);
  const currentStage = STAGE_DEFS.find((d) => stageMap.get(d.key)?.status === 'running');

  // 回看模式：打开时从磁盘列出全部产物文件
  useEffect(() => {
    if (!open || running || !preparedId) return;
    let cancelled = false;
    setArtifacts(null);
    (async () => {
      try {
        const res = await window.viewPoint.listStep1Artifacts({ preparedId });
        if (!cancelled) setArtifacts(res.items || []);
      } catch (e) {
        if (!cancelled) {
          setArtifacts([]);
          message.warning(`读取产物列表失败：${e instanceof Error ? e.message : String(e)}`);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, running, preparedId, message]);

  // 流式文本自动滚动到底部
  useEffect(() => {
    const el = streamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [streamingText]);

  // 产物 Collapse：展开时才挂载 ArtifactContent（antd Collapse 默认懒渲染面板）
  const renderArtifactCollapse = (names: string[]) => {
    if (!preparedId || !names.length) return null;
    const unique = Array.from(new Set(names));
    return (
      <Collapse
        size="small"
        items={unique.map((name) => ({
          key: name,
          label: (
            <Space size={8}>
              <span>{artifactLabel(name)}</span>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {name}
              </Text>
            </Space>
          ),
          children: <ArtifactContent preparedId={preparedId} name={name} />,
        }))}
      />
    );
  };

  const renderRunning = () => (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <div>
        <Text>{currentStage ? `当前阶段：${currentStage.label}` : '生成中…'}</Text>
        <Progress percent={percent} size="small" status="active" />
      </div>
      <Steps
        direction="vertical"
        size="small"
        items={STAGE_DEFS.map((d) => {
          const s = stageMap.get(d.key);
          return {
            title: (
              <Space size={8}>
                <span>{d.label}</span>
                {s?.status === 'skipped' ? <Tag>已跳过</Tag> : null}
                {s && s.status !== 'running' && s.durationMs != null ? (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {formatDuration(s.durationMs)}
                  </Text>
                ) : null}
              </Space>
            ),
            status: stepsStatus(s?.status),
            description: s?.message ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {s.message}
              </Text>
            ) : null,
          };
        })}
      />
      {streamingText ? (
        <div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            实时流式输出
          </Text>
          <div
            ref={streamRef}
            style={{
              maxHeight: 180,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              fontFamily: 'monospace',
              fontSize: 12,
              background: 'rgba(0,0,0,0.25)',
              padding: 8,
              borderRadius: 6,
              marginTop: 4,
            }}
          >
            {streamingText.slice(-6000)}
          </div>
        </div>
      ) : null}
      {renderArtifactCollapse(
        STAGE_DEFS.flatMap((d) => {
          const s = stageMap.get(d.key);
          if (!s || s.status === 'running') return [];
          return s.artifactNames;
        }),
      )}
    </Space>
  );

  const renderReview = () => {
    if (!preparedId) return <Empty description="缺少 preparedId，无法读取中间产物" />;
    if (artifacts === null) return <Spin />;
    if (!artifacts.length) return <Empty description="暂无中间产物缓存" />;
    return (
      <Collapse
        size="small"
        items={artifacts.map((it) => ({
          key: it.name,
          label: (
            <Space size={8} wrap>
              <span>{artifactLabel(it.name)}</span>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {it.name}
              </Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {formatSize(it.size)}
              </Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {new Date(it.mtimeMs).toLocaleString()}
              </Text>
            </Space>
          ),
          children: <ArtifactContent preparedId={preparedId} name={it.name} />,
        }))}
      />
    );
  };

  return (
    <Modal
      open={open}
      title={running ? '生成过程详情' : '中间产物'}
      onCancel={onClose}
      maskClosable={false}
      width={720}
      footer={
        running ? (
          <Space>
            <Button onClick={onClose}>关闭（生成继续）</Button>
            <Button danger onClick={onCancel}>
              取消生成
            </Button>
          </Space>
        ) : (
          <Button onClick={onClose}>关闭</Button>
        )
      }
    >
      {running ? renderRunning() : renderReview()}
    </Modal>
  );
}
