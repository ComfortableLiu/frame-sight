import { describe, expect, it } from 'vitest';
import reducer, {
  clearAgentSessionMessages,
  createAgentSession,
  removeAgentSession,
  restoreState,
  setAgentSessionVideo,
  type FlowState,
} from './flowSlice.js';

function stateWithSessions(): FlowState {
  const first = createAgentSession({ videoPath: '/tmp/first.mp4', videoDurationSeconds: 12 });
  first.id = 'first';
  first.updatedAt = 100;
  first.messages = [{ id: 'm1', role: 'user', content: '第一条', timestamp: 1 }];
  first.isRunning = true;
  first.taskState = {
    currentTask: '旧任务',
    currentTaskId: 'task-1',
    currentTaskResult: '旧结果',
    epoch: 2,
    finishedTasks: [],
    interruptedTasks: [],
  };
  const second = createAgentSession({ videoPath: '/tmp/second.mp4' });
  second.id = 'second';
  second.updatedAt = 200;
  second.messages = [{ id: 'm2', role: 'user', content: '第二条', timestamp: 2 }];
  return {
    llmSettings: { agentChatModel: '' },
    agentSessions: { first, second },
    agentCurrentSessionId: 'first',
  };
}

describe('Agent 会话状态', () => {
  it('创建会话时初始化视频、产物目录和任务状态', () => {
    const session = createAgentSession({ videoPath: '/tmp/video.mp4', videoDurationSeconds: 30 });
    expect(session.videoPath).toBe('/tmp/video.mp4');
    expect(session.videoDurationSeconds).toBe(30);
    expect(session.outputDir).toMatch(/^\d{4}-\d{2}-\d{2}_agent_[a-z0-9]+$/);
    expect(session.messages).toEqual([]);
    expect(session.taskState?.currentTaskId).toBe('');
    expect(session.taskState?.epoch).toBe(0);
  });

  it('设置视频时只更新目标会话的视频上下文', () => {
    const state = stateWithSessions();
    const next = reducer(state, setAgentSessionVideo({
      sessionId: 'second',
      videoPath: '/tmp/new.mp4',
      videoDurationSeconds: 45,
    }));
    expect(next.agentSessions.second.videoPath).toBe('/tmp/new.mp4');
    expect(next.agentSessions.second.videoDurationSeconds).toBe(45);
    expect(next.agentSessions.first.videoPath).toBe('/tmp/first.mp4');
  });

  it('清空只重置目标会话的消息和任务状态，保留视频与产物目录', () => {
    const state = stateWithSessions();
    const next = reducer(state, clearAgentSessionMessages({ sessionId: 'first' }));
    expect(next.agentSessions.first.messages).toEqual([]);
    expect(next.agentSessions.first.isRunning).toBe(false);
    expect(next.agentSessions.first.taskState?.currentTaskId).toBe('');
    expect(next.agentSessions.first.videoPath).toBe('/tmp/first.mp4');
    expect(next.agentSessions.first.videoDurationSeconds).toBe(12);
    expect(next.agentSessions.first.outputDir).toBe(state.agentSessions.first.outputDir);
    expect(next.agentSessions.second.messages).toHaveLength(1);
  });

  it('删除当前会话后选择最近更新的剩余会话', () => {
    const next = reducer(stateWithSessions(), removeAgentSession('first'));
    expect(next.agentSessions.first).toBeUndefined();
    expect(next.agentCurrentSessionId).toBe('second');
  });

  it('旧缓存缺少视频时长时仍可恢复', () => {
    const state = stateWithSessions();
    delete state.agentSessions.first.videoDurationSeconds;
    const next = reducer(undefined, restoreState(state));
    expect(next.agentSessions.first.videoPath).toBe('/tmp/first.mp4');
    expect(next.agentSessions.first.videoDurationSeconds).toBeUndefined();
    expect(next.agentSessions.first.isRunning).toBe(false);
  });
});
