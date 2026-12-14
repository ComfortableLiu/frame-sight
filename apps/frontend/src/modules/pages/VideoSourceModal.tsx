import { useEffect, useState } from 'react';
import { Alert, Button, Empty, Modal, Segmented, Tag, Tooltip, Typography } from 'antd';
import { FolderOpenOutlined, UploadOutlined, VideoCameraOutlined } from '@ant-design/icons';
import type { VideoAnalysisRecord } from '../../store/analysisSlice.js';
import { useRouter } from '../router/Router.js';

interface VideoSourceModalProps {
  open: boolean;
  records: VideoAnalysisRecord[];
  onCancel: () => void;
  onSelect: (record: VideoAnalysisRecord) => Promise<boolean>;
  onUpload: () => Promise<boolean>;
}

type SourceMode = 'library' | 'upload';

function formatFileSize(size: number): string {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GB`;
  if (size >= 1024 ** 2) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

export function VideoSourceModal({
  open,
  records,
  onCancel,
  onSelect,
  onUpload,
}: VideoSourceModalProps): JSX.Element {
  const { push } = useRouter();
  const [mode, setMode] = useState<SourceMode>(records.length ? 'library' : 'upload');
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    if (open) {
      setMode(records.length ? 'library' : 'upload');
      setPending(null);
      setActionError('');
    }
  }, [open]);

  const runAction = async (key: string, action: () => Promise<boolean>) => {
    if (pending) return;
    setPending(key);
    setActionError('');
    try {
      if (await action()) onCancel();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(null);
    }
  };

  const openAnalysisLibrary = () => {
    if (pending) return;
    onCancel();
    push('analysis');
  };

  return (
    <Modal
      className="video-source-modal"
      title={<h1 className="video-source-title">选择视频</h1>}
      open={open}
      onCancel={() => { if (!pending) onCancel(); }}
      footer={null}
      width={560}
      centered
      closable={!pending}
      maskClosable={!pending}
      keyboard={!pending}
      style={{ maxWidth: 'calc(100vw - 24px)' }}
    >
      <Segmented
        className="video-source-segmented"
        value={mode}
        block
        disabled={Boolean(pending)}
        onChange={(value) => {
          setMode(value as SourceMode);
          setActionError('');
        }}
        options={[
          { value: 'library', label: <span className="video-source-option"><VideoCameraOutlined />从列表选择</span> },
          { value: 'upload', label: <span className="video-source-option"><UploadOutlined />重新上传</span> },
        ]}
      />

      {actionError && <Alert className="video-source-error" type="error" showIcon message={actionError} />}

      {mode === 'library' ? (
        records.length ? (
          <ul className="video-source-list" aria-label="可选择的视频">
            {records.map((record, index) => (
              <li key={record.id} className="video-source-item">
                <Tooltip title={record.filePath}>
                  <button
                    type="button"
                    className="video-source-record"
                    autoFocus={index === 0 && !pending}
                    disabled={Boolean(pending)}
                    aria-busy={pending === record.id}
                    onClick={() => void runAction(record.id, () => onSelect(record))}
                  >
                    <span className="video-source-record-main">
                      <span className="video-source-record-name">{record.fileName}</span>
                      <span className="video-source-record-meta">
                        {record.durationSeconds != null ? `${Math.round(record.durationSeconds)} 秒` : '时长未知'}
                        {' · '}{formatFileSize(record.fileSize)}
                      </span>
                    </span>
                    <Tag color={record.status === 'ready' ? 'success' : 'warning'}>
                      {pending === record.id
                        ? '选择中'
                        : record.status === 'ready'
                          ? '已完成'
                          : `部分完成${record.failures?.length ? ` · ${record.failures.length} 段失败` : ''}`}
                    </Tag>
                  </button>
                </Tooltip>
              </li>
            ))}
          </ul>
        ) : (
          <Empty className="video-source-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已完成分析的视频" />
        )
      ) : (
        <div className="video-source-upload">
          <VideoCameraOutlined className="video-source-upload-icon" />
          <h2>重新上传视频</h2>
          <p>选择本地视频文件。若视频尚未分析，将自动加入分析列表，完成后需重新选择。</p>
          <Button
            type="primary"
            icon={<UploadOutlined />}
            autoFocus={!pending}
            loading={pending === 'upload'}
            disabled={Boolean(pending)}
            onClick={() => void runAction('upload', onUpload)}
          >
            重新上传
          </Button>
        </div>
      )}

      <div className="video-source-footer">
        <Typography.Text type="secondary">共 {records.length} 个可用视频</Typography.Text>
        <Button type="link" icon={<FolderOpenOutlined />} disabled={Boolean(pending)} onClick={openAnalysisLibrary}>
          管理分析列表
        </Button>
      </div>
    </Modal>
  );
}
