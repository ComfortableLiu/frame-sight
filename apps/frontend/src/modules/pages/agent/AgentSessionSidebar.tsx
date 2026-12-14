import { useState } from 'react';
import { Button, Input, Modal, Popconfirm, Tag, Tooltip } from 'antd';
import { ClearOutlined, DeleteOutlined, EditOutlined, FolderOpenOutlined, PlusOutlined } from '@ant-design/icons';
import type { AgentChatSession } from '../../../store/flowSlice.js';
import { isImeConfirmation } from './chatInput.js';

interface AgentSessionSidebarProps {
  sessions: AgentChatSession[];
  currentSessionId: string | null;
  locked: boolean;
  onSelect: (sessionId: string) => void;
  onCreate: () => void;
  onRename: (sessionId: string, title: string) => void;
  onClear: (sessionId: string) => void;
  onDelete: (sessionId: string) => void | Promise<void>;
  onOpenOutput: (sessionId: string) => void;
  onClose?: () => void;
}

function fileName(path?: string): string {
  if (!path) return '未选择视频';
  return path.split(/[/\\]/).pop() || path;
}

export function AgentSessionSidebar({
  sessions,
  currentSessionId,
  locked,
  onSelect,
  onCreate,
  onRename,
  onClear,
  onDelete,
  onOpenOutput,
  onClose,
}: AgentSessionSidebarProps): JSX.Element {
  const [renaming, setRenaming] = useState<AgentChatSession | null>(null);
  const [title, setTitle] = useState('');

  const openRename = (session: AgentChatSession) => {
    setRenaming(session);
    setTitle(session.title);
  };
  const commitRename = () => {
    const next = title.trim();
    if (renaming && next) onRename(renaming.id, next.slice(0, 50));
    setRenaming(null);
  };

  return (
    <aside className="agent-session-sidebar" aria-label="Agent 会话">
      <div className="agent-sidebar-header">
        <span>会话</span>
        <Button size="small" type="text" icon={<PlusOutlined />} disabled={locked} onClick={onCreate} aria-label="新建会话" />
      </div>
      <Button className="agent-new-session" icon={<PlusOutlined />} disabled={locked} onClick={onCreate}>
        新建会话
      </Button>
      <div className="agent-session-list">
        {sessions.length === 0 && <div className="agent-sidebar-empty">暂无会话</div>}
        {sessions.map((session) => (
          <div key={session.id} className={`agent-session-item ${session.id === currentSessionId ? 'active' : ''}`}>
            <button
              type="button"
              className="agent-session-main"
              disabled={locked}
              aria-current={session.id === currentSessionId ? 'page' : undefined}
              onClick={() => onSelect(session.id)}
            >
              <span className="agent-session-title">{session.title || '未命名'}</span>
              <Tooltip title={session.videoPath}>
                <span className="agent-session-video">{fileName(session.videoPath)}</span>
              </Tooltip>
              <span className="agent-session-meta">
                {session.messages.length} 条消息
                {session.isRunning && <Tag color="processing">执行中</Tag>}
              </span>
            </button>
            <div className="agent-session-actions">
              <Tooltip title="重命名">
                <Button type="text" size="small" icon={<EditOutlined />} disabled={locked} onClick={() => openRename(session)} aria-label={`重命名 ${session.title}`} />
              </Tooltip>
              <Tooltip title="打开产物目录">
                <Button type="text" size="small" icon={<FolderOpenOutlined />} onClick={() => onOpenOutput(session.id)} aria-label={`打开 ${session.title} 的产物目录`} />
              </Tooltip>
              <Popconfirm
                title="清空当前对话？"
                description="保留视频和产物文件，仅清除消息与任务状态。"
                okText="清空"
                cancelText="取消"
                onConfirm={() => onClear(session.id)}
              >
                <Button type="text" size="small" icon={<ClearOutlined />} disabled={locked || !session.messages.length} aria-label={`清空 ${session.title}`} />
              </Popconfirm>
              <Popconfirm
                title="删除会话？"
                description="对话与产物文件将同步删除，此操作不可恢复。"
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                onConfirm={() => onDelete(session.id)}
              >
                <Button type="text" size="small" danger icon={<DeleteOutlined />} disabled={locked} aria-label={`删除 ${session.title}`} />
              </Popconfirm>
            </div>
          </div>
        ))}
      </div>
      {onClose && <Button className="agent-mobile-close" onClick={onClose}>收起会话</Button>}

      <Modal
        title="重命名会话"
        open={Boolean(renaming)}
        onOk={commitRename}
        onCancel={() => setRenaming(null)}
        okText="保存"
        cancelText="取消"
        okButtonProps={{ disabled: !title.trim() }}
        destroyOnClose
      >
        <Input
          autoFocus
          value={title}
          maxLength={50}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            if (isImeConfirmation(event.nativeEvent)) return;
            commitRename();
          }}
          aria-label="会话名称"
        />
      </Modal>
    </aside>
  );
}
