import { Alert, Button, Popconfirm, Tag, Tooltip } from 'antd';
import { FileSearchOutlined, FolderOpenOutlined, ReloadOutlined, VideoCameraOutlined } from '@ant-design/icons';
import type { AgentAnalysisController } from './useAgentAnalysis.js';

interface AgentContextPanelProps {
  videoPath: string;
  durationSeconds: number | null;
  analysis: AgentAnalysisController;
  disabled: boolean;
  onPickVideo: () => void;
  onOpenAnalysis: () => void;
  onOpenViewer: () => void;
  onOpenOutput: () => void;
  onRunFull: (force: boolean) => void;
  onClose?: () => void;
}

function fileName(path: string): string {
  return path.split(/[/\\]/).pop() || path;
}

function formatVideoDuration(seconds: number | null): string {
  if (seconds == null) return '时长未知';
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}` : `${minutes} 分 ${rest} 秒`;
}

export function AgentContextPanel({
  videoPath,
  durationSeconds,
  analysis,
  disabled,
  onPickVideo,
  onOpenAnalysis,
  onOpenViewer,
  onOpenOutput,
  onRunFull,
  onClose,
}: AgentContextPanelProps): JSX.Element {
  const generating = analysis.status === 'generating' || analysis.status === 'queued';
  const reportReady = analysis.status === 'ready' || analysis.status === 'partial';
  const statusText = analysis.status === 'queued'
    ? '排队中'
    : generating
      ? '分析中'
    : analysis.status === 'ready'
      ? '报告就绪'
      : analysis.status === 'partial'
        ? '部分完成'
        : analysis.status === 'error'
          ? '分析失败'
          : '报告缺失';
  const statusColor = generating ? 'processing' : analysis.status === 'ready' ? 'success' : analysis.status === 'partial' ? 'warning' : analysis.status === 'error' ? 'error' : 'default';

  return (
    <aside className="agent-context-panel" aria-label="视频与报告">
      <div className="agent-context-title">视频与报告</div>
      <Button type="primary" block icon={<VideoCameraOutlined />} disabled={disabled || generating} onClick={onPickVideo}>
        {videoPath ? '更换视频' : '选择视频'}
      </Button>

      {videoPath ? (
        <>
          <div className="agent-video-card">
            <Tooltip title={videoPath}>
              <div className="agent-video-name">{fileName(videoPath)}</div>
            </Tooltip>
            <div className="agent-video-duration">{formatVideoDuration(durationSeconds)}</div>
          </div>

          <div className="agent-analysis-summary">
            <div className="agent-analysis-row">
              <span>结构化报告</span>
              <Tag color={statusColor}>{statusText}</Tag>
            </div>
            <div className="agent-analysis-row">
              <span>SRT 字幕</span>
              <Tag color={analysis.srtText ? 'success' : 'default'}>{analysis.srtText ? '已就绪' : '未生成'}</Tag>
            </div>
          </div>

          {analysis.status === 'partial' && (
            <Alert
              type="warning"
              showIcon
              message={`${analysis.failedSegments.length} 个分段失败`}
              description="可继续对话，也可在分析产物中重试失败段。"
            />
          )}
          {analysis.status === 'error' && <Alert type="error" showIcon message="分析失败" description={analysis.error} />}

          <div className="agent-context-actions">
            {generating ? (
              <Button block onClick={onOpenAnalysis}>查看分析进度</Button>
            ) : reportReady || analysis.status === 'error' ? (
              <Button block icon={<FileSearchOutlined />} onClick={onOpenViewer}>查看分析产物</Button>
            ) : (
              <Button block type="primary" disabled={disabled} onClick={() => onRunFull(false)}>生成内容分析</Button>
            )}
            {!generating && (
              <Popconfirm
                title="从头重新分析当前视频？"
                description="将清除当前报告与字幕缓存，并重新调用模型。"
                okText="重新分析"
                cancelText="取消"
                onConfirm={() => onRunFull(true)}
              >
                <Button block icon={<ReloadOutlined />} disabled={disabled}>重新分析</Button>
              </Popconfirm>
            )}
            <Button block icon={<FolderOpenOutlined />} onClick={onOpenOutput}>打开产物目录</Button>
          </div>
        </>
      ) : (
        <div className="agent-context-empty">选择视频后会自动恢复缓存或生成内容分析报告。</div>
      )}
      {onClose && <Button className="agent-mobile-close" onClick={onClose}>收起面板</Button>}
    </aside>
  );
}
