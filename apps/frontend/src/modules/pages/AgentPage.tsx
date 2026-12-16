import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { App as AntdApp, Button } from 'antd';
import { RobotOutlined, SendOutlined, VideoCameraOutlined } from '@ant-design/icons';
import {
  clearAgentSessionMessages,
  createAgentSession,
  generateOutputDir,
  removeAgentSession,
  renameAgentSession,
  selectAgentChatModelId,
  selectAgentSessionsSorted,
  selectCurrentAgentSession,
  setAgentCurrentSessionId,
  setAgentSessionRunning,
  setAgentSessionVideo,
  upsertAgentSession,
  type AgentChatMessage,
  type AgentChatSession,
} from '../../store/flowSlice.js';
import { selectModelConfig, selectModelConfigLoaded, setModelConfig } from '../../store/modelConfigSlice.js';
import { store, cacheSave } from '../../store/index.js';
import { computeMaxAllowedStep, setFlowMode } from '../../store/commentarySlice.js';
import {
  createLlmCaller,
  createToolRegistry,
  runAgent,
  serializeResultPayload,
  type ToolRuntimeDeps,
  type AgentRunInput,
  type AgentStage,
  type TodoItem,
} from '../../agent/index.js';
import { resolveModelChatEndpoint } from '../../utils/modelChatEndpoint.js';
import { generateSrtWithRetry } from '../../agent/report.js';
import { registerVideoForAnalysis } from '../../agent/analysisService.js';
import { isAnalysisUsable, selectUsableAnalysisRecords, type VideoAnalysisRecord } from '../../store/analysisSlice.js';
import { runStartupBench, loadSavedBench, type StartupBenchResult } from '../../agent/startupBench.js';
import { createTokenUsageTracker, formatTokens, type TokenRunStats } from '../../agent/tokenUsage.js';
import { useTheme } from '../../hooks/useTheme.js';
import { useRouter, stepToRoute } from '../router/Router.js';
import { MessageView, stageToLabel } from './agentPageHelpers.js';
import { AnalysisProgressModal } from './AnalysisProgressModal.js';
import { ReportViewerModal } from './ReportViewerModal.js';
import { VideoSourceModal } from './VideoSourceModal.js';
import { useAgentAnalysis } from './agent/useAgentAnalysis.js';
import { AgentSessionSidebar } from './agent/AgentSessionSidebar.js';
import { AgentContextPanel } from './agent/AgentContextPanel.js';
import { ToolCallDetailModal } from './agent/ToolCallDetailModal.js';
import { canSubmitAgentMessage, isImeConfirmation } from './agent/chatInput.js';
import { openVideoWithDuration } from './agent/videoSelection.js';
import { abortActiveAgentRun, type ActiveRun } from './agent/runControl.js';

const EXAMPLE_PROMPTS = [
  '总结视频的主要内容和关键时间点',
  '找出静音段，去掉后导出视频',
  '搜索字幕中的关键词并列出上下文',
];

function newId(): string {
  return `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function AgentPageContent(): JSX.Element {
  const dispatch = useDispatch();
  const { message, modal } = AntdApp.useApp();
  const sessions = useSelector(selectAgentSessionsSorted);
  const currentSession = useSelector(selectCurrentAgentSession);
  const videoRecords = useSelector(selectUsableAnalysisRecords);
  const agentChatModelId = useSelector(selectAgentChatModelId);
  const modelConfig = useSelector(selectModelConfig);
  const modelConfigLoaded = useSelector(selectModelConfigLoaded);
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const { push: pushRoute } = useRouter();

  const [durationSeconds, setDurationSeconds] = useState<number | null>(null);
  const [videoSourceOpen, setVideoSourceOpen] = useState(false);
  const [input, setInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [stage, setStage] = useState<AgentStage>({ kind: 'idle' });
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [todoExpanded, setTodoExpanded] = useState(false);
  const [tokenStats, setTokenStats] = useState<TokenRunStats | null>(null);
  const [analysisModalOpen, setAnalysisModalOpen] = useState(false);
  const [reportViewerOpen, setReportViewerOpen] = useState(false);
  const [viewerDirPath, setViewerDirPath] = useState<string | null>(null);
  const [viewerInitialTab, setViewerInitialTab] = useState<'report' | 'srt'>('report');
  const [toolCallDetail, setToolCallDetail] = useState<AgentChatMessage | null>(null);
  const [sessionPanelOpen, setSessionPanelOpen] = useState(false);
  const [contextPanelOpen, setContextPanelOpen] = useState(false);
  const [showBackBottom, setShowBackBottom] = useState(false);
  const [startupBench, setStartupBench] = useState<StartupBenchResult | null>(loadSavedBench);
  const [benchStatus, setBenchStatus] = useState<string>(startupBench ? '' : '测速中…');

  const activeRunRef = useRef<ActiveRun | null>(null);
  const cancelledRunsRef = useRef(new Set<string>());
  const autoTriedRef = useRef(new Set<string>());
  const lastStatusLabelRef = useRef('');
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const followBottomRef = useRef(true);

  const videoPath = currentSession?.videoPath ?? '';
  const isRunning = currentSession?.isRunning ?? false;
  const busy = submitting || isRunning;
  const messages = currentSession?.messages ?? [];

  const analysis = useAgentAnalysis({
    sessionId: currentSession?.id ?? null,
    videoPath,
    durationSeconds,
    agentChatModelId,
    modelConfig,
  });

  const enterCommentary = useCallback(() => {
    dispatch(setFlowMode('normal'));
    const cs = store.getState().commentary;
    pushRoute(stepToRoute(Math.min(cs.currentStep, computeMaxAllowedStep(cs))));
  }, [dispatch, pushRoute]);

  useEffect(() => {
    if (modelConfigLoaded) return;
    let cancelled = false;
    (async () => {
      try {
        const config = await window.viewPoint.getModelConfig();
        if (!cancelled && config?.platforms) dispatch(setModelConfig(config));
      } catch { /* 设置页仍可重新加载 */ }
    })();
    return () => { cancelled = true; };
  }, [modelConfigLoaded, dispatch]);

  useEffect(() => {
    if (startupBench) return;
    let cancelled = false;
    (async () => {
      try {
        const endpoint = agentChatModelId ? resolveModelChatEndpoint(agentChatModelId, modelConfig) : null;
        const caller = endpoint ? createLlmCaller(endpoint) : null;
        const { description } = await runStartupBench(
          caller ? () => caller : (() => null as unknown as import('../../agent/types.js').LlmCaller),
          endpoint,
        );
        if (!cancelled) {
          setStartupBench(loadSavedBench());
          setBenchStatus(description);
          setTimeout(() => { if (!cancelled) setBenchStatus(''); }, 5000);
        }
      } catch {
        if (!cancelled) setBenchStatus('');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDurationSeconds(currentSession?.videoDurationSeconds ?? null);
    setTodos([]);
    setStage({ kind: 'idle' });
    setInput('');
    setSessionPanelOpen(false);
    setContextPanelOpen(false);
    followBottomRef.current = true;
    setShowBackBottom(false);
    const scrollFrame = requestAnimationFrame(() => {
      chatEndRef.current?.scrollIntoView({ block: 'end' });
    });
    const sessionId = currentSession?.id;
    const path = currentSession?.videoPath;
    if (sessionId && path && currentSession?.videoDurationSeconds == null) {
      window.viewPoint.getMediaDuration(path).then((duration) => {
        if (cancelled) return;
        setDurationSeconds(duration);
        dispatch(setAgentSessionVideo({ sessionId, videoPath: path, videoDurationSeconds: duration }));
      }).catch(() => {});
    }
    return () => {
      cancelled = true;
      cancelAnimationFrame(scrollFrame);
    };
  }, [currentSession?.id, dispatch]);

  useEffect(() => {
    if (!followBottomRef.current) return;
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [currentSession?.messages?.length]);

  useEffect(() => {
    if (!videoPath || !agentChatModelId || !modelConfigLoaded || busy) return;
    if (analysis.restoredKey !== analysis.contextKey || analysis.status !== 'idle' || analysis.structuredReport) return;
    if (autoTriedRef.current.has(analysis.contextKey)) return;
    autoTriedRef.current.add(analysis.contextKey);
    setAnalysisModalOpen(true);
    void analysis.runFull(false);
  }, [analysis.contextKey, analysis.restoredKey, analysis.status, analysis.structuredReport, agentChatModelId, modelConfigLoaded, videoPath, busy]);

  const appendMessage = useCallback((sessionId: string, nextMessage: AgentChatMessage) => {
    const session = store.getState().flow.agentSessions[sessionId];
    if (!session) return;
    dispatch(upsertAgentSession({ ...session, messages: [...session.messages, nextMessage] }));
    cacheSave();
  }, [dispatch]);

  const updateSession = useCallback((session: AgentChatSession, patch: Partial<AgentChatSession>) => {
    dispatch(upsertAgentSession({ ...session, ...patch }));
    cacheSave();
  }, [dispatch]);

  const createSession = useCallback((input?: { videoPath?: string; videoDurationSeconds?: number | null }) => {
    const session = createAgentSession(input);
    dispatch(upsertAgentSession(session));
    dispatch(setAgentCurrentSessionId(session.id));
    return session;
  }, [dispatch]);

  const handleNewSession = useCallback(() => {
    if (busy) {
      message.warning('请先停止当前 Agent 任务');
      return;
    }
    createSession();
  }, [busy, createSession, message]);

  const handleSelectSession = useCallback((sessionId: string) => {
    if (busy) {
      message.warning('执行期间暂不能切换会话，请先停止当前任务');
      return;
    }
    dispatch(setAgentCurrentSessionId(sessionId));
  }, [busy, dispatch, message]);

  const openRegisteredVideo = useCallback(async (analysisRecord: VideoAnalysisRecord) => {
    const path = analysisRecord.filePath;
    let detectedDuration = analysisRecord.durationSeconds;
    const openVideo = () => {
      const currentId = store.getState().flow.agentCurrentSessionId;
      const session = currentId ? store.getState().flow.agentSessions[currentId] : null;
      if (session && session.videoPath !== path && session.messages.length > 0) {
        modal.confirm({
          title: '在新会话中打开这个视频？',
          content: '为避免旧对话影响新视频，将保留当前会话并创建一个空白工作区。',
          okText: '新建会话',
          cancelText: '取消',
          onOk: () => { createSession({ videoPath: path, videoDurationSeconds: detectedDuration }); },
        });
        return;
      }
      if (session) {
        dispatch(setAgentSessionVideo({ sessionId: session.id, videoPath: path, videoDurationSeconds: detectedDuration }));
        setDurationSeconds(detectedDuration);
      } else {
        createSession({ videoPath: path, videoDurationSeconds: detectedDuration });
      }
    };
    await openVideoWithDuration({
      path,
      getDuration: async (filePath) => analysisRecord.durationSeconds ?? window.viewPoint.getMediaDuration(filePath),
      onOpen: openVideo,
      onDuration: (duration) => {
        detectedDuration = duration;
        const currentId = store.getState().flow.agentCurrentSessionId;
        const session = currentId ? store.getState().flow.agentSessions[currentId] : null;
        if (session?.videoPath !== path) return;
        dispatch(setAgentSessionVideo({ sessionId: session.id, videoPath: path, videoDurationSeconds: duration }));
        setDurationSeconds(duration);
      },
    });
  }, [createSession, dispatch, modal]);

  const handleOpenVideo = useCallback(async (filePath: string): Promise<boolean> => {
    const analysisRecord = await registerVideoForAnalysis({
      filePath,
      agentChatModelId,
      modelConfig,
    });
    if (!isAnalysisUsable(analysisRecord.status)) {
      message.info('已加入分析列表，完成后才能使用');
      pushRoute('analysis');
      return true;
    }
    await openRegisteredVideo(analysisRecord);
    return true;
  }, [agentChatModelId, modelConfig, message, pushRoute, openRegisteredVideo]);

  const handlePickVideo = useCallback(async (): Promise<boolean> => {
    if (busy) {
      message.warning('请先停止当前任务');
      return false;
    }
    const picked = await window.viewPoint.pickVideoFile();
    if (picked.canceled || !picked.filePath) return false;
    return handleOpenVideo(picked.filePath);
  }, [busy, message, handleOpenVideo]);

  const handleOpenOutput = useCallback(async (sessionId: string) => {
    const session = store.getState().flow.agentSessions[sessionId];
    if (!session) return;
    const outputDir = session.outputDir ?? generateOutputDir();
    if (!session.outputDir) updateSession(session, { outputDir });
    try {
      const result = await window.viewPoint.ensureAgentOutputDir({ dirName: outputDir });
      await window.viewPoint.openInFinder({ dirPath: result.absPath });
    } catch (err) {
      message.error(err instanceof Error ? err.message : String(err));
    }
  }, [message, updateSession]);

  const handleClearSession = useCallback((sessionId: string) => {
    if (busy) {
      message.warning('请先停止当前任务');
      return;
    }
    dispatch(clearAgentSessionMessages({ sessionId }));
    setTodos([]);
    setStage({ kind: 'idle' });
    message.success('对话已清空，视频和产物已保留');
  }, [busy, dispatch, message]);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    if (busy) {
      message.warning('请先停止当前任务');
      return;
    }
    const session = store.getState().flow.agentSessions[sessionId];
    if (!session) return;
    try {
      if (session.outputDir) {
        const dir = await window.viewPoint.ensureAgentOutputDir({ dirName: session.outputDir });
        const deleted = await window.viewPoint.deleteAgentOutputDir({ absPath: dir.absPath });
        if (!deleted.success) throw new Error(deleted.error || '产物目录删除失败');
      }
      dispatch(removeAgentSession(sessionId));
      message.success('会话及产物已删除');
    } catch (err) {
      message.error(`删除失败，会话已保留：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [busy, dispatch, message]);

  const handleRenameSession = useCallback((sessionId: string, title: string) => {
    dispatch(renameAgentSession({ sessionId, title }));
    message.success('会话已重命名');
  }, [dispatch, message]);

  const handleRunFull = useCallback((force: boolean) => {
    setReportViewerOpen(false);
    setAnalysisModalOpen(true);
    void analysis.runFull(force);
  }, [analysis]);

  const handleRetryAnalysis = useCallback(() => {
    if (analysis.failedSegments.length && analysis.snapshotAvailable) void analysis.retrySegments();
    else void analysis.runFull(false);
  }, [analysis]);

  const handleRetrySegments = useCallback((indexes?: number[]) => {
    setReportViewerOpen(false);
    setAnalysisModalOpen(true);
    void analysis.retrySegments(indexes);
  }, [analysis]);

  const handleOpenReportViewer = useCallback(async () => {
    let dir: string | null = null;
    if (currentSession?.outputDir) {
      try {
        const result = await window.viewPoint.ensureAgentOutputDir({ dirName: currentSession.outputDir });
        dir = result.absPath;
      } catch { /* 无目录时仍可查看报告和字幕 */ }
    }
    setViewerDirPath(dir);
    setReportViewerOpen(true);
  }, [currentSession?.outputDir]);

  const handleOpenTarget = useCallback((target: string) => {
    if (target === 'view-report' || target === 'view-srt') {
      setViewerInitialTab(target === 'view-srt' ? 'srt' : 'report');
      void handleOpenReportViewer();
    }
  }, [handleOpenReportViewer]);

  const handleStop = useCallback(() => {
    const active = activeRunRef.current;
    if (!abortActiveAgentRun(active, cancelledRunsRef.current, ({ runId }) => {
      void window.viewPoint.ffmpegCancel(runId).catch(() => {});
      void window.viewPoint.agentScriptToolCleanup(runId).catch(() => {});
    })) return;
    if (!active) return;
    analysis.cancel();
    setSubmitting(false);
    activeRunRef.current = null;
    const latest = store.getState().flow.agentSessions[active.sessionId];
    if (latest) {
      updateSession(latest, {
        messages: latest.messages.map((item) => item.runId === active.runId ? { ...item, cancelled: true } : item),
      });
      appendMessage(active.sessionId, {
        id: newId(),
        role: 'assistant',
        content: '已停止',
        timestamp: Date.now(),
        isStatusMessage: true,
      });
      dispatch(setAgentSessionRunning({ sessionId: active.sessionId, isRunning: false }));
    }
    setStage({ kind: 'idle' });
  }, [analysis, appendMessage, dispatch, updateSession]);

  const handleSend = useCallback(async () => {
    const text = input.trim();
    if (!text || busy) return;
    if (!agentChatModelId) {
      message.info('请先配置 Agent 模型');
      pushRoute('settings');
      return;
    }
    const session = currentSession;
    if (!session || !videoPath) {
      message.warning('请先选择视频文件');
      return;
    }
    if (analysis.status === 'generating' || analysis.status === 'queued') {
      setAnalysisModalOpen(true);
      message.info('内容分析进行中，完成后即可发送，当前输入已保留');
      return;
    }
    if (analysis.restoredKey !== analysis.contextKey) {
      message.info('正在恢复当前视频的分析缓存，请稍候');
      return;
    }

    const outputDir = session.outputDir ?? generateOutputDir();
    if (!session.outputDir) updateSession(session, { outputDir });
    const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    activeRunRef.current = { sessionId: session.id, runId, controller };
    setSubmitting(true);
    setInput('');
    setTodos([]);
    setTokenStats(null);
    setStage({ kind: 'classifying_intent' });
    lastStatusLabelRef.current = '';
    followBottomRef.current = true;
    appendMessage(session.id, { id: newId(), role: 'user', content: text, timestamp: Date.now(), runId });
    const current = store.getState().flow.agentSessions[session.id];
    if (current && (!current.title || current.title === '新会话')) {
      dispatch(upsertAgentSession({ ...current, title: text.slice(0, 20) }));
    }
    dispatch(setAgentSessionRunning({ sessionId: session.id, isRunning: true }));

    try {
      const access = await window.viewPoint.fsAccess({ filePath: videoPath });
      if (!access.exists || !access.readable) throw new Error('视频文件已不存在或不可读，请重新选择');
      if (analysis.status !== 'ready' && analysis.status !== 'partial') setAnalysisModalOpen(true);
      const ready = await analysis.ensureReady();
      if (controller.signal.aborted) return;
      setAnalysisModalOpen(false);

      const endpoint = resolveModelChatEndpoint(agentChatModelId, modelConfig);
      if (!endpoint) throw new Error('模型配置无效');
      const tokenTracker = createTokenUsageTracker(setTokenStats);
      const caller = tokenTracker.wrap(createLlmCaller(endpoint));
      const textRef = modelConfig.analysisModels?.text;
      const textEndpoint = (textRef ? resolveModelChatEndpoint(textRef, modelConfig) : null) ?? endpoint;
      const textCaller = createLlmCaller(textEndpoint);
      const prepared = await window.viewPoint.prepareSource({ filePath: videoPath, runId });
      const dirRes = await window.viewPoint.ensureAgentOutputDir({ dirName: outputDir });
      const toolDeps: ToolRuntimeDeps = {
        videoPath,
        preparedId: prepared.preparedId,
        inputPath: prepared.inputPath,
        outputBaseDir: dirRes.absPath,
        durationSeconds: prepared.durationSeconds ?? durationSeconds,
        srtText: ready.srt,
        runId,
        uploadToObjectStorage: (filePath) => window.viewPoint.uploadToObjectStorage(filePath),
        generateSrt: async (path, signal) => generateSrtWithRetry(
          textCaller,
          textEndpoint,
          path,
          signal,
          (filePath) => window.viewPoint.uploadToObjectStorage(filePath),
          undefined,
          session.id,
        ),
      };
      const tools = createToolRegistry(toolDeps);
      const freshSession = store.getState().flow.agentSessions[session.id] ?? session;
      const conversationMessages = freshSession.messages
        .filter((item) => !item.cancelled && !item.isStepMessage && !item.isStatusMessage && item.role !== 'system')
        .map((item) => ({ role: item.role as 'user' | 'assistant', content: item.content }));
      const agentInput: AgentRunInput = {
        userInput: text,
        videoContext: {
          localVideoPath: videoPath,
          durationSeconds: prepared.durationSeconds ?? durationSeconds,
          structuredReport: ready.report,
          srtText: ready.srt,
          preparedId: prepared.preparedId,
          inputPath: prepared.inputPath,
        },
        conversationContext: { messages: conversationMessages },
        llmCaller: caller,
        tools,
        endpoint,
        signal: controller.signal,
        config: { maxToolSteps: 12, enableFinalSummary: true, enableIntentClassification: true, enableTaskStateMachine: true },
        taskState: freshSession.taskState,
        runId,
        callbacks: {
          onStageChange: (nextStage) => {
            if (controller.signal.aborted) return;
            setStage(nextStage);
            if (nextStage.kind === 'idle' || nextStage.kind === 'react_executing') return;
            const label = stageToLabel(nextStage);
            if (!label || label === lastStatusLabelRef.current) return;
            lastStatusLabelRef.current = label;
            appendMessage(session.id, {
              id: newId(),
              role: 'assistant',
              content: label,
              timestamp: Date.now(),
              isStatusMessage: true,
              runId,
            });
          },
          onTodosReady: (items) => {
            if (controller.signal.aborted) return;
            setTodos(items);
            setTodoExpanded(true);
          },
          onTodoUpdate: (items) => { if (!controller.signal.aborted) setTodos(items); },
          onReActStep: (step) => {
            if (controller.signal.aborted) return;
            appendMessage(session.id, {
              id: newId(),
              role: 'assistant',
              content: `工具: ${step.toolDisplayName} — ${step.result.success ? '成功' : '失败'}`,
              timestamp: Date.now(),
              isStepMessage: true,
              toolCallName: step.toolName,
              toolCallArgs: step.args,
              toolCallResult: {
                success: step.result.success,
                output: step.result.output,
                error: step.result.error,
                durationMs: step.result.durationMs,
                audit: step.result.audit,
              },
              runId,
            });
          },
        },
      };
      const output = await runAgent(agentInput);
      if (controller.signal.aborted || cancelledRunsRef.current.has(runId)) return;
      appendMessage(session.id, {
        id: newId(),
        role: 'assistant',
        content: serializeResultPayload(output.payload),
        timestamp: Date.now(),
        runId,
      });
      const latest = store.getState().flow.agentSessions[session.id] ?? session;
      if (output.updatedTaskState) updateSession(latest, { taskState: output.updatedTaskState });
    } catch (err) {
      if (!controller.signal.aborted && !cancelledRunsRef.current.has(runId)) {
        appendMessage(session.id, {
          id: newId(),
          role: 'assistant',
          content: `执行出错：${err instanceof Error ? err.message : String(err)}`,
          timestamp: Date.now(),
          runId,
        });
      }
    } finally {
      await window.viewPoint.agentScriptToolCleanup(runId).catch(() => {});
      if (activeRunRef.current?.runId === runId) {
        activeRunRef.current = null;
        dispatch(setAgentSessionRunning({ sessionId: session.id, isRunning: false }));
        setSubmitting(false);
        setStage({ kind: 'idle' });
      }
      cancelledRunsRef.current.delete(runId);
    }
  }, [input, busy, agentChatModelId, currentSession, videoPath, analysis, message, pushRoute, appendMessage, dispatch, durationSeconds, modelConfig, updateSession]);

  const stageLabel = useMemo(() => stageToLabel(stage), [stage]);
  const todoDone = todos.filter((item) => item.status === 'done').length;
  const currentTodo = todos.find((item) => item.status === 'in_progress') ?? null;
  /** 收起面板也始终可见的“当前正在干什么”一行 */
  const activityText = useMemo(() => {
    const parts: string[] = [];
    if (stage.kind !== 'idle' && stageLabel) parts.push(stageLabel);
    if (currentTodo) parts.push(currentTodo.description);
    return parts.join(' · ');
  }, [currentTodo, stage.kind, stageLabel]);
  const inputHint = !agentChatModelId
    ? '未配置 Agent 模型，发送时将引导你进入设置。'
    : !videoPath
      ? '请先选择视频文件。'
      : analysis.status === 'generating' || analysis.status === 'queued'
        ? '内容分析进行中，完成后即可发送，当前输入会保留。'
        : analysis.status === 'error'
          ? '分析失败，可重试或在产物面板中调整。'
          : analysis.status === 'partial'
            ? `${analysis.failedSegments.length} 个分段失败，可继续对话或先重试。`
            : 'Enter 发送，Shift+Enter 换行。';

  return (
    <div className="app-page agent-page">
      <div className="topbar">
        <div className="topbar-brand">Frame Sight</div>
        <Button className="agent-panel-toggle agent-session-toggle" onClick={() => setSessionPanelOpen((open) => !open)} aria-expanded={sessionPanelOpen}>会话</Button>
        <div className="topbar-actions">
          {benchStatus && <span className="topbar-status bench-status">{benchStatus}</span>}
          <Button className="agent-panel-toggle agent-context-toggle" onClick={() => setContextPanelOpen((open) => !open)} aria-expanded={contextPanelOpen}>视频与报告</Button>
          <Button onClick={() => pushRoute('home')}>首页</Button>
          <Button onClick={() => pushRoute('analysis')}>分析列表</Button>
          <Button onClick={enterCommentary}>影视解说</Button>
          <Button onClick={() => pushRoute('settings')}>设置</Button>
          <div className="theme-switcher" aria-label="主题">
            <button className={`theme-btn ${themeMode === 'light' ? 'active' : ''}`} onClick={() => setThemeMode('light')} title="浅色模式">☀</button>
            <button className={`theme-btn ${themeMode === 'dark' ? 'active' : ''}`} onClick={() => setThemeMode('dark')} title="深色模式">☾</button>
            <button className={`theme-btn ${themeMode === 'system' ? 'active' : ''}`} onClick={() => setThemeMode('system')} title="跟随系统">◐</button>
          </div>
        </div>
      </div>

      <div className={`agent-workspace ${sessionPanelOpen ? 'sessions-open' : ''} ${contextPanelOpen ? 'context-open' : ''}`}>
        {(sessionPanelOpen || contextPanelOpen) && (
          <button className="agent-workspace-backdrop" aria-label="收起侧边面板" onClick={() => { setSessionPanelOpen(false); setContextPanelOpen(false); }} />
        )}
        <AgentSessionSidebar
          sessions={sessions}
          currentSessionId={currentSession?.id ?? null}
          locked={busy}
          onSelect={handleSelectSession}
          onCreate={handleNewSession}
          onRename={handleRenameSession}
          onClear={handleClearSession}
          onDelete={handleDeleteSession}
          onOpenOutput={(sessionId) => void handleOpenOutput(sessionId)}
          onClose={() => setSessionPanelOpen(false)}
        />

        <main className="chat-panel" aria-label="Agent 对话">
          {stage.kind !== 'idle' && (
            <div className="agent-stage-bar" role="status" aria-live="polite">
              <span className="spinner" />
              <span>{stageLabel}</span>
              {todos.length > 0 && <span>{todoDone}/{todos.length} 已完成</span>}
              {tokenStats && tokenStats.calls > 0 && (
                <span
                  className="token-stats"
                  title={`累计 ${tokenStats.calls} 次请求：输入 ${tokenStats.promptTokens} / 输出 ${tokenStats.completionTokens} tokens${tokenStats.cacheHitRate != null ? `，缓存命中 ${Math.round(tokenStats.cacheHitRate * 100)}%` : ''}`}
                >
                  输入 {formatTokens(tokenStats.promptTokens)}
                  {tokenStats.cacheHitRate != null && `（缓存 ${Math.round(tokenStats.cacheHitRate * 100)}%）`}
                  {' · '}输出 {formatTokens(tokenStats.completionTokens)}
                  {' · '}{Math.round(tokenStats.outputTokensPerSec)} tok/s
                </span>
              )}
            </div>
          )}

          <div
            ref={chatScrollRef}
            className="chat-scroll"
            onScroll={(event) => {
              const element = event.currentTarget;
              const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= 120;
              followBottomRef.current = nearBottom;
              setShowBackBottom(!nearBottom && messages.length > 0);
            }}
          >
            {messages.length === 0 && (
              <div className="chat-empty">
                <RobotOutlined className="chat-empty-icon" />
                <h2>{videoPath ? '描述你的分析与剪辑需求' : '从选择一个视频开始'}</h2>
                <p>{videoPath ? 'Agent 会结合结构化报告、字幕和工具完成任务。' : '选择视频后会自动恢复已有分析，或生成新的内容报告。'}</p>
                {!videoPath ? (
                  <Button type="primary" icon={<VideoCameraOutlined />} onClick={() => setVideoSourceOpen(true)}>选择视频</Button>
                ) : (
                  <div className="agent-example-list">
                    {EXAMPLE_PROMPTS.map((prompt) => (
                      <button key={prompt} type="button" onClick={() => setInput(prompt)}>{prompt}</button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {messages.map((item) => (
              <MessageView key={item.id} message={item} onOpenTarget={handleOpenTarget} onOpenTool={setToolCallDetail} />
            ))}
            <div ref={chatEndRef} />
          </div>

          {showBackBottom && (
            <Button
              className="agent-back-bottom"
              size="small"
              onClick={() => {
                followBottomRef.current = true;
                setShowBackBottom(false);
                chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
              }}
            >
              回到底部
            </Button>
          )}

          {todos.length > 0 && (
            <div className="todo-panel">
              <button
                type="button"
                className="todo-toggle"
                aria-expanded={todoExpanded}
                aria-controls="agent-todo-list"
                onClick={() => setTodoExpanded((expanded) => !expanded)}
              >
                <span>{todoExpanded ? '▾' : '▸'}</span>
                执行计划
                <span className="todo-count">{todoDone}/{todos.length}</span>
                {activityText && (
                  <span className="todo-current" title={activityText}>
                    {stage.kind !== 'idle' && <span className="spinner" aria-hidden="true" />}
                    <span className="todo-current-text">{activityText}</span>
                  </span>
                )}
              </button>
              {todoExpanded && (
                <ul className="todo-list" id="agent-todo-list">
                  {todos.map((item) => (
                    <li key={item.id} className={`todo-item ${item.status}`}>
                      <span className={`todo-status ${item.status}`} aria-hidden="true">
                        {item.status === 'done' ? '✓' : item.status === 'in_progress' ? '◉' : '○'}
                      </span>
                      <div className="todo-item-content">
                        <div>
                          {item.description}
                          {item.toolHint && <code className="todo-tool-hint">{item.toolHint}</code>}
                        </div>
                        {item.result && <div className="todo-result">{item.result}</div>}
                        {item.lastError && <div className="todo-error">{item.lastError}（已尝试 {item.attempts} 次）</div>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <form className="input-area" aria-label="发送 Agent 消息" onSubmit={(event) => { event.preventDefault(); void handleSend(); }}>
            <label htmlFor="agent-message-input" className="visually-hidden">描述视频分析或剪辑需求</label>
            <textarea
              id="agent-message-input"
              className="input-textarea"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={videoPath ? '输入需求，例如：去掉静音段并导出' : '选择视频后输入你的需求'}
              disabled={busy}
              rows={3}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey) return;
                event.preventDefault();
                if (isImeConfirmation(event.nativeEvent)) return;
                event.currentTarget.form?.requestSubmit();
              }}
            />
            <div className="input-footer">
              <span className="input-hint">{inputHint}</span>
              {busy ? (
                <Button danger onClick={handleStop}>停止</Button>
              ) : (
                <Button
                  type="primary"
                  htmlType="submit"
                  icon={<SendOutlined />}
                  disabled={!canSubmitAgentMessage(busy, analysis.status === 'generating' || analysis.status === 'queued') || !input.trim() || !videoPath || !agentChatModelId}
                >
                  发送
                </Button>
              )}
            </div>
          </form>
        </main>

        <AgentContextPanel
          videoPath={videoPath}
          durationSeconds={durationSeconds}
          analysis={analysis}
          disabled={busy}
          onPickVideo={() => setVideoSourceOpen(true)}
          onOpenAnalysis={() => setAnalysisModalOpen(true)}
          onOpenViewer={() => void handleOpenReportViewer()}
          onOpenOutput={() => { if (currentSession) void handleOpenOutput(currentSession.id); }}
          onRunFull={handleRunFull}
          onClose={() => setContextPanelOpen(false)}
        />
      </div>

      <VideoSourceModal
        open={videoSourceOpen}
        records={videoRecords}
        onCancel={() => setVideoSourceOpen(false)}
        onSelect={(record) => handleOpenVideo(record.filePath)}
        onUpload={handlePickVideo}
      />

      {analysisModalOpen && (
        <AnalysisProgressModal
          status={analysis.status === 'generating' ? 'generating' : analysis.status}
          progress={analysis.progress}
          estimate={analysis.estimate}
          error={analysis.error}
          tokenUsage={analysis.tokenUsage}
          failedSegments={analysis.failedSegments}
          snapshotAvailable={analysis.snapshotAvailable}
          onRetry={handleRetryAnalysis}
          onRetrySegments={handleRetrySegments}
          onCancel={() => { analysis.cancel(); setAnalysisModalOpen(false); }}
          onClose={() => setAnalysisModalOpen(false)}
        />
      )}

      {reportViewerOpen && (
        <ReportViewerModal
          report={analysis.structuredReport}
          srt={analysis.srtText}
          outputDirPath={viewerDirPath}
          initialTab={viewerInitialTab}
          status={analysis.status}
          failedSegments={analysis.failedSegments}
          snapshotAvailable={analysis.snapshotAvailable}
          onRegenerateReport={() => { setReportViewerOpen(false); setAnalysisModalOpen(true); void analysis.regenerateReport(); }}
          onRegenerateSrt={() => { setReportViewerOpen(false); setAnalysisModalOpen(true); void analysis.regenerateSrt(); }}
          onRetrySegments={handleRetrySegments}
          onClose={() => setReportViewerOpen(false)}
        />
      )}

      <ToolCallDetailModal message={toolCallDetail} onClose={() => setToolCallDetail(null)} />
    </div>
  );
}

export function AgentPage(): JSX.Element {
  return (
    <AntdApp>
      <AgentPageContent />
    </AntdApp>
  );
}
