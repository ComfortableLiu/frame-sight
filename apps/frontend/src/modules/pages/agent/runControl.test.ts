import { describe, expect, it, vi } from 'vitest';
import { abortActiveAgentRun } from './runControl.js';

describe('Agent 停止控制', () => {
  it('立即中止当前 run 并释放提交状态，不等待工具结束', () => {
    const controller = new AbortController();
    const active = { sessionId: 'session-1', runId: 'run-1', controller };
    const cancelledRuns = new Set<string>();
    let submitting = true;
    const onAbort = vi.fn(() => { submitting = false; });

    expect(abortActiveAgentRun(active, cancelledRuns, onAbort)).toBe(true);

    expect(controller.signal.aborted).toBe(true);
    expect(submitting).toBe(false);
    expect(onAbort).toHaveBeenCalledWith(active);
    expect(abortActiveAgentRun(active, cancelledRuns, onAbort)).toBe(false);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });
});
