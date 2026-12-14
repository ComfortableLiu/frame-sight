import { useState } from 'react';
import { Alert, Button, Modal, Popconfirm, Space, Tabs, Tag } from 'antd';
import type { AgentAnalysisStatus } from './agent/useAgentAnalysis.js';
import type { ReportSegmentFailure } from '../../agent/report.js';

interface ReportViewerModalProps {
  report: string;
  srt: string;
  outputDirPath: string | null;
  initialTab?: 'report' | 'srt';
  status?: AgentAnalysisStatus;
  failedSegments?: ReportSegmentFailure[];
  snapshotAvailable?: boolean;
  onRegenerateReport?: () => void;
  onRegenerateSrt?: () => void;
  onRetrySegments?: (indexes?: number[]) => void;
  onClose: () => void;
}

function formatSeconds(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60);
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

export function ReportViewerModal({
  report,
  srt,
  outputDirPath,
  initialTab = 'report',
  status = 'ready',
  failedSegments = [],
  snapshotAvailable = false,
  onRegenerateReport,
  onRegenerateSrt,
  onRetrySegments,
  onClose,
}: ReportViewerModalProps): JSX.Element {
  const [tab, setTab] = useState<'report' | 'srt'>(initialTab);
  const busy = status === 'generating';

  return (
    <Modal title="分析产物" open onCancel={onClose} footer={null} width={840} destroyOnClose>
      <Tabs
        activeKey={tab}
        onChange={(key) => setTab(key as 'report' | 'srt')}
        items={[
          {
            key: 'report',
            label: '结构化报告',
            children: (
              <>
                <div className="report-viewer-toolbar">
                  <Space>
                    {status === 'partial' && <Tag color="warning">部分完成</Tag>}
                    {status === 'error' && <Tag color="error">生成失败</Tag>}
                  </Space>
                  {onRegenerateReport && (
                    <Button size="small" loading={busy} disabled={!srt.trim()} onClick={onRegenerateReport}>
                      仅重新生成报告
                    </Button>
                  )}
                </div>
                {!srt.trim() && <Alert type="info" showIcon message="重新生成报告需要先有一份 SRT 字幕。" />}
                {failedSegments.length > 0 && (
                  <Alert
                    type="warning"
                    showIcon
                    message={`${failedSegments.length} 个分段分析失败，当前报告可能不完整`}
                    description={
                      <div className="analysis-failures">
                        {failedSegments.map((segment) => (
                          <div key={segment.index} className="analysis-failure-row">
                            <div>
                              <strong>第 {segment.index + 1} 段</strong>（{formatSeconds(segment.startSec)}–{formatSeconds(segment.endSec)}）
                              <div className="analysis-error-detail">{segment.error}（已尝试 {segment.attempts} 次）</div>
                            </div>
                            {snapshotAvailable && onRetrySegments && (
                              <Button size="small" disabled={busy} onClick={() => onRetrySegments([segment.index])}>重试此段</Button>
                            )}
                          </div>
                        ))}
                        {snapshotAvailable && onRetrySegments ? (
                          <Button size="small" type="primary" disabled={busy} onClick={() => onRetrySegments()}>重试全部失败段</Button>
                        ) : (
                          <span>分段快照已失效，请使用“仅重新生成报告”。</span>
                        )}
                      </div>
                    }
                  />
                )}
                <pre className="report-viewer-content">{report || '暂无结构化报告'}</pre>
              </>
            ),
          },
          {
            key: 'srt',
            label: 'SRT 字幕',
            children: (
              <>
                {onRegenerateSrt && (
                  <div className="report-viewer-toolbar report-viewer-toolbar-end">
                    <Popconfirm
                      title="重新识别 SRT 字幕？"
                      description="成功后当前结构化报告将失效，需要重新生成。"
                      okText="重新识别"
                      cancelText="取消"
                      onConfirm={onRegenerateSrt}
                    >
                      <Button size="small" loading={busy}>重新识别字幕</Button>
                    </Popconfirm>
                  </div>
                )}
                <pre className="report-viewer-content">{srt || '暂无 SRT 字幕'}</pre>
              </>
            ),
          },
        ]}
      />

      {outputDirPath && (
        <div className="modal-actions">
          <Button onClick={() => window.viewPoint.openInFinder({ dirPath: outputDirPath })}>
            打开产物目录
          </Button>
        </div>
      )}
    </Modal>
  );
}
