import { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { App as AntdApp, Button, Popconfirm, Progress as AntdProgress, Table as AntdTable, Tag, Tooltip } from 'antd';
import { DeleteOutlined, FileSearchOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { selectAgentChatModelId } from '../../store/flowSlice.js';
import { selectModelConfig, selectModelConfigLoaded, setModelConfig } from '../../store/modelConfigSlice.js';
import { selectAnalysisRecords, type VideoAnalysisRecord } from '../../store/analysisSlice.js';
import {
  cancelVideoAnalysis,
  deleteVideoAnalysis,
  registerVideoForAnalysis,
  startVideoAnalysis,
} from '../../agent/analysisService.js';
import { useAgentAnalysis } from './agent/useAgentAnalysis.js';
import { useRouter } from '../router/Router.js';
import { AnalysisProgressModal } from './AnalysisProgressModal.js';
import { ReportViewerModal } from './ReportViewerModal.js';

const STATUS_LABELS: Record<VideoAnalysisRecord['status'], { text: string; color: string }> = {
  idle: { text: '待分析', color: 'default' },
  queued: { text: '排队中', color: 'processing' },
  generating: { text: '分析中', color: 'processing' },
  ready: { text: '已完成', color: 'success' },
  partial: { text: '部分完成', color: 'warning' },
  error: { text: '失败', color: 'error' },
};

function AnalysisLibraryContent(): JSX.Element {
  const dispatch = useDispatch();
  const { message } = AntdApp.useApp();
  const { back } = useRouter();
  const records = useSelector(selectAnalysisRecords);
  const agentChatModelId = useSelector(selectAgentChatModelId);
  const modelConfig = useSelector(selectModelConfig);
  const modelConfigLoaded = useSelector(selectModelConfigLoaded);
  const [adding, setAdding] = useState(false);
  const [viewerPath, setViewerPath] = useState('');
  const [progressPath, setProgressPath] = useState('');
  const analysis = useAgentAnalysis({
    sessionId: null,
    videoPath: viewerPath || progressPath,
    durationSeconds: null,
    agentChatModelId,
    modelConfig,
  });

  useEffect(() => {
    if (modelConfigLoaded) return;
    window.viewPoint.getModelConfig().then((config) => {
      if (config?.platforms) dispatch(setModelConfig(config));
    }).catch(() => {});
  }, [modelConfigLoaded, dispatch]);

  const requireModel = () => {
    if (!modelConfigLoaded) {
      message.info('模型配置加载中，请稍候');
      return false;
    }
    if (agentChatModelId) return true;
    message.warning('请先在设置中配置 Agent 模型');
    return false;
  };

  const handleAdd = async () => {
    if (!requireModel()) return;
    const picked = await window.viewPoint.pickVideoFile();
    if (picked.canceled) return;
    const paths = picked.filePaths ?? (picked.filePath ? [picked.filePath] : []);
    if (!paths.length) return;
    setAdding(true);
    try {
      for (const filePath of paths) {
        await registerVideoForAnalysis({ filePath, agentChatModelId, modelConfig });
      }
      message.success(paths.length > 1 ? `已加入 ${paths.length} 个视频，正在并行分析` : '已加入分析列表');
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  };

  const handleStart = (record: VideoAnalysisRecord) => {
    if (!requireModel()) return;
    void startVideoAnalysis(record, {
      agentChatModelId,
      modelConfig,
      mode: record.status === 'partial' ? 'retry' : 'full',
      segmentIndexes: record.status === 'partial' ? record.failures?.map((failure) => failure.index) : undefined,
      force: record.status === 'error',
    }).catch(() => {});
  };

  const handleStartAll = () => {
    if (!requireModel()) return;
    records.filter((record) => record.status === 'idle' || record.status === 'error' || record.status === 'partial').forEach(handleStart);
  };

  return (
    <div className="app-page analysis-library-page">
      <div className="topbar">
        <Button onClick={back}>← 返回</Button>
        <div className="topbar-brand">分析列表</div>
        <div className="topbar-actions">
          <Button onClick={handleStartAll} disabled={!records.some((record) => record.status === 'idle' || record.status === 'error' || record.status === 'partial')}>
            全部分析
          </Button>
          <Button type="primary" icon={<PlusOutlined />} loading={adding} onClick={handleAdd}>
            添加视频
          </Button>
        </div>
      </div>

      <div className="analysis-library-summary">
        <span>共 {records.length} 个视频</span>
        <span>默认并行 2 路，同视频自动判重并共享结果</span>
      </div>

      <div className="analysis-table-wrapper" tabIndex={0} role="region" aria-labelledby="analysis-table-caption">
        <table className="analysis-table">
          <caption id="analysis-table-caption">视频分析任务列表</caption>
          <thead>
            <tr>
              <th scope="col">视频</th>
              <th scope="col">状态</th>
              <th scope="col">进度</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {records.length === 0 && (
              <tr>
                <td colSpan={4} className="analysis-table-empty">暂无视频，点击“添加视频”开始分析。</td>
              </tr>
            )}
            {records.map((record) => {
              const status = STATUS_LABELS[record.status];
              const hasProgress = record.progress && record.progress.total > 0;
              return (
                <tr key={record.id}>
                  <th scope="row">
                    <Tooltip title={record.filePath}>
                      <div className="analysis-record-name">{record.fileName}</div>
                    </Tooltip>
                    <div className="analysis-record-meta">
                      {record.durationSeconds != null ? `${Math.round(record.durationSeconds)} 秒` : '时长未知'} · {formatFileSize(record.fileSize)}
                    </div>
                  </th>
                  <td data-label="状态">
                    <Tag color={status.color}>{status.text}</Tag>
                    {record.error && <div className="analysis-record-error">{record.error}</div>}
                  </td>
                  <td data-label="进度">
                    {hasProgress ? (
                      <div className="analysis-record-progress">
                        <AntdProgress
                          percent={Math.round((record.progress!.current / record.progress!.total) * 100)}
                          size="small"
                          showInfo={false}
                          aria-label={`${record.fileName} 分析进度`}
                        />
                        <span>{record.progress!.phase} {record.progress!.current}/{record.progress!.total}</span>
                      </div>
                    ) : (
                      <span className="analysis-record-muted">{record.status === 'queued' ? '等待空闲槽位' : '—'}</span>
                    )}
                    {record.estimate && <div className="analysis-record-muted">预计剩余 {record.estimate}</div>}
                  </td>
                  <td data-label="操作">
                    <div className="analysis-record-actions">
                      {(record.status === 'queued' || record.status === 'generating') && (
                        <Button size="small" onClick={() => cancelVideoAnalysis(record.id)}>取消</Button>
                      )}
                      {(record.status === 'idle' || record.status === 'error') && (
                        <Button size="small" icon={<ReloadOutlined />} onClick={() => handleStart(record)}>开始</Button>
                      )}
                      {record.status === 'partial' && (
                        <Button size="small" icon={<ReloadOutlined />} onClick={() => handleStart(record)}>重试失败段</Button>
                      )}
                      {(record.status === 'ready' || record.status === 'partial') && (
                        <Button size="small" icon={<FileSearchOutlined />} onClick={() => setViewerPath(record.filePath)}>产物</Button>
                      )}
                      {(record.status === 'queued' || record.status === 'generating') && (
                        <Button size="small" onClick={() => setProgressPath(record.filePath)}>进度</Button>
                      )}
                      <Popconfirm
                        title="删除分析记录？"
                        description="将删除当前共享报告和字幕缓存，不删除视频文件或其他产物。"
                        okText="删除"
                        cancelText="取消"
                        onConfirm={() => deleteVideoAnalysis(record.id)}
                      >
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除 ${record.fileName} 的分析记录`} />
                      </Popconfirm>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {progressPath && (
        <AnalysisProgressModal
          status={analysis.status}
          progress={analysis.progress}
          estimate={analysis.estimate}
          error={analysis.error}
          tokenUsage={analysis.tokenUsage}
          failedSegments={analysis.failedSegments}
          snapshotAvailable={analysis.snapshotAvailable}
          onRetry={() => analysis.failedSegments.length ? void analysis.retrySegments() : void analysis.runFull(false)}
          onRetrySegments={(indexes) => void analysis.retrySegments(indexes)}
          onCancel={() => { analysis.cancel(); setProgressPath(''); }}
          onClose={() => setProgressPath('')}
        />
      )}

      {viewerPath && (
        <ReportViewerModal
          report={analysis.structuredReport}
          srt={analysis.srtText}
          outputDirPath={null}
          status={analysis.status}
          failedSegments={analysis.failedSegments}
          snapshotAvailable={analysis.snapshotAvailable}
          onRegenerateReport={() => void analysis.regenerateReport()}
          onRegenerateSrt={() => void analysis.regenerateSrt()}
          onRetrySegments={(indexes) => void analysis.retrySegments(indexes)}
          onClose={() => setViewerPath('')}
        />
      )}
    </div>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function AnalysisLibraryPage(): JSX.Element {
  return (
    <AntdApp>
      <AnalysisLibraryContent />
    </AntdApp>
  );
}
