import { useEffect } from 'react';
import { Button, Modal } from 'antd';
import type { ReportProgress, ReportSegmentFailure } from '../../agent/report.js';

const PHASE_GROUPS = [
  { title: '提取音频', steps: ['分离音频', '音频拆分', '语音识别', '字幕合成'] },
  { title: '分段分析', steps: ['视频拆分', '视频分析', '合并报告'] },
] as const;

const ALL_PHASES: readonly string[] = PHASE_GROUPS.flatMap((group) => group.steps);

export type AnalysisModalStatus = 'idle' | 'queued' | 'generating' | 'ready' | 'partial' | 'error';

interface AnalysisProgressModalProps {
  status: AnalysisModalStatus;
  progress: ReportProgress | null;
  estimate: string;
  error: string | null;
  tokenUsage?: { promptTokens: number; completionTokens: number; cachedPromptTokens?: number } | null;
  failedSegments?: ReportSegmentFailure[];
  snapshotAvailable?: boolean;
  onRetry: () => void;
  onRetrySegments?: (indexes?: number[]) => void;
  onCancel?: () => void;
  onClose: () => void;
}

type StepState = 'pending' | 'active' | 'done' | 'error';

export function AnalysisProgressModal({
  status,
  progress,
  estimate,
  error,
  tokenUsage,
  failedSegments = [],
  snapshotAvailable = false,
  onRetry,
  onRetrySegments,
  onCancel,
  onClose,
}: AnalysisProgressModalProps): JSX.Element {
  const phaseIndex = progress ? ALL_PHASES.indexOf(progress.phase) : -1;
  const finished = status === 'ready' || status === 'partial' || status === 'idle';
  const activeIndex = finished ? ALL_PHASES.length : phaseIndex < 0 ? 0 : phaseIndex;

  useEffect(() => {
    if (status !== 'ready') return;
    const timer = setTimeout(onClose, 1200);
    return () => clearTimeout(timer);
  }, [status, onClose]);

  const stepState = (index: number): StepState => {
    if (finished || index < activeIndex) return 'done';
    if (index === activeIndex) return status === 'error' ? 'error' : 'active';
    return 'pending';
  };

  return (
    <Modal
      title="视频内容分析"
      open
      onCancel={onClose}
      maskClosable={status !== 'generating' && status !== 'queued'}
      width={640}
      footer={status === 'generating' || status === 'queued' ? (
        <>
          <Button onClick={onClose}>后台继续</Button>
          {onCancel && <Button danger onClick={onCancel}>取消分析</Button>}
        </>
      ) : status === 'error' ? (
        <>
          <Button onClick={onClose}>关闭</Button>
          <Button type="primary" onClick={onRetry}>重试</Button>
        </>
      ) : (
        <Button onClick={onClose}>关闭</Button>
      )}
    >
      <div role="status" aria-live="polite" className="analysis-live-status">
        {status === 'queued' && '任务排队中，将自动开始分析'}
        {status === 'ready' && '分析完成，报告已就绪'}
        {status === 'partial' && `分析完成，${failedSegments.length} 个分段失败`}
        {status === 'idle' && '字幕已更新，请重新生成结构化报告'}
        {status === 'error' && '视频内容分析失败'}
      </div>

      {PHASE_GROUPS.map((group) => (
        <div key={group.title} className="analysis-step-group">
          <div className="analysis-step-group-title">{group.title}</div>
          <ul className="analysis-steps">
            {group.steps.map((step) => {
              const state = stepState(ALL_PHASES.indexOf(step));
              const showProgress = state === 'active' && progress && progress.total > 0;
              return (
                <li key={step} className={`analysis-step ${state}`}>
                  <span className="analysis-step-icon" aria-hidden="true">
                    {state === 'done' ? '✓' : state === 'active' ? <span className="spinner" /> : state === 'error' ? '✗' : '○'}
                  </span>
                  <div className="analysis-step-main">
                    <span className="analysis-step-label">
                      {step}
                      {showProgress && <span className="analysis-step-count">{progress.current}/{progress.total}</span>}
                      {state === 'active' && progress?.detail && (
                        <span className="analysis-step-detail">{progress.detail}</span>
                      )}
                    </span>
                    {state === 'active' && progress && (
                      <progress
                        className="analysis-modal-progress"
                        max={progress.total > 0 ? progress.total : 1}
                        value={progress.total > 0 ? progress.current : undefined}
                        aria-label={`${step}进度`}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {tokenUsage && tokenUsage.promptTokens + tokenUsage.completionTokens > 0 && (
        <div className="analysis-estimate">
          已消耗 tokens：输入 {tokenUsage.promptTokens.toLocaleString()}
          {tokenUsage.cachedPromptTokens != null && tokenUsage.promptTokens > 0 && (
            <>（缓存命中 {Math.round((tokenUsage.cachedPromptTokens / tokenUsage.promptTokens) * 100)}%）</>
          )}
          {' '}/ 输出 {tokenUsage.completionTokens.toLocaleString()}（共 {(tokenUsage.promptTokens + tokenUsage.completionTokens).toLocaleString()}）
        </div>
      )}
      {(status === 'generating' || status === 'queued') && estimate && <div className="analysis-estimate">预计剩余 {estimate}</div>}
      {status === 'ready' && <div className="analysis-done">✓ 分析完成，报告已就绪</div>}
      {status === 'idle' && <div className="analysis-done">✓ 字幕已更新，旧报告已失效，请重新生成结构化报告</div>}
      {status === 'error' && (
        <div className="analysis-error-banner">
          <div className="analysis-error-icon">⚠</div>
          <div className="analysis-error-title">视频内容分析失败</div>
          <div className="analysis-error-detail">{error ?? '未知错误'}</div>
        </div>
      )}

      {failedSegments.length > 0 && (
        <div className="analysis-failures">
          <div className="analysis-failures-title">以下分段未能完成分析：</div>
          {failedSegments.map((segment) => (
            <div key={segment.index} className="analysis-failure-row">
              <div>
                <strong>第 {segment.index + 1} 段</strong>
                <span>（{Math.floor(segment.startSec / 60)}:{String(Math.floor(segment.startSec % 60)).padStart(2, '0')}–{Math.floor(segment.endSec / 60)}:{String(Math.floor(segment.endSec % 60)).padStart(2, '0')}）</span>
                <div className="analysis-error-detail">{segment.error}（已尝试 {segment.attempts} 次）</div>
              </div>
              {snapshotAvailable && onRetrySegments && (
                <Button size="small" onClick={() => onRetrySegments([segment.index])}>重试此段</Button>
              )}
            </div>
          ))}
          {snapshotAvailable && onRetrySegments && (
            <Button type="primary" size="small" onClick={() => onRetrySegments()}>重试全部失败段</Button>
          )}
        </div>
      )}
    </Modal>
  );
}
