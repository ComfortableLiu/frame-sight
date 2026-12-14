import { Alert, Modal, Tag } from 'antd';
import type { AgentChatMessage } from '../../../store/flowSlice.js';
import { parseToolReturn } from '../../../agent/result/builder.js';
import { ToolContentView } from '../toolContentView.js';

interface ToolCallDetailModalProps {
  message: AgentChatMessage | null;
  onClose: () => void;
}

function prettyJson(raw: string): string {
  if (!raw) return '(无输出)';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function ToolCallDetailModal({ message, onClose }: ToolCallDetailModalProps): JSX.Element {
  const result = message?.toolCallResult;
  const parsed = result?.output ? parseToolReturn(result.output) : null;
  const audit = result?.audit;

  return (
    <Modal
      title={message?.toolCallName ? `工具调用：${message.toolCallName}` : '工具调用'}
      open={Boolean(message)}
      onCancel={onClose}
      footer={null}
      width={760}
      destroyOnClose
    >
      {message?.toolCallName && (
        <div className="tool-call-detail">
          <div className="tool-call-summary">
            <Tag color="blue">{message.toolCallName}</Tag>
            {message.toolCallName.startsWith('dynamic_') && <Tag color="orange">动态工具</Tag>}
            <Tag color={result?.success ? 'success' : 'error'}>{result?.success ? '成功' : '失败'}</Tag>
            {result?.durationMs != null && <span>耗时 {result.durationMs}ms</span>}
          </div>

          <h4>调用参数</h4>
          <pre className="tool-content-json">{JSON.stringify(message.toolCallArgs ?? {}, null, 2)}</pre>

          {result?.error && <Alert type="error" showIcon message="执行错误" description={result.error} />}
          {parsed?.description && <p>{parsed.description}</p>}
          {parsed?.content && (
            <>
              <h4>结构化结果</h4>
              <ToolContentView content={parsed.content} />
            </>
          )}

          {audit && (
            <div className="tool-audit-panel">
              <h4>审计信息</h4>
              {audit.blockedRules && audit.blockedRules.length > 0 && (
                <div>拦截规则：{audit.blockedRules.join('、')}</div>
              )}
              {audit.outputFiles && audit.outputFiles.length > 0 && (
                <div>产物文件：{audit.outputFiles.join('、')}</div>
              )}
              {audit.durationMs != null && <div>沙箱耗时：{audit.durationMs}ms</div>}
            </div>
          )}

          <details className="tool-raw-output">
            <summary>原始输出</summary>
            <pre className="tool-content-json">{prettyJson(result?.output ?? '')}</pre>
          </details>
        </div>
      )}
    </Modal>
  );
}
