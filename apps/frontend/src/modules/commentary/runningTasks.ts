import { useSyncExternalStore } from 'react';

/**
 * 跨页面共享的在途任务登记表。
 * 批量/单条任务在组件卸载后继续运行，因此占用标记不能放在组件 state 里，
 * 否则切步再回来会出现同 key 并发写同一输出文件的问题。
 * 组件卸载不清 registry，只有任务真正结束才调用 endTask 移除。
 */
const tasks = new Set<string>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> = new Set();

function notify(): void {
  snapshot = new Set(tasks);
  for (const l of listeners) l();
}

/** 登记任务；同 key 已在运行时返回 false（调用方应放弃本次执行）。 */
export function beginTask(key: string): boolean {
  if (tasks.has(key)) return false;
  tasks.add(key);
  notify();
  return true;
}

/** 任务真正结束时移除登记。 */
export function endTask(key: string): void {
  if (tasks.delete(key)) notify();
}

/** 非组件环境查询某 key 是否在途。 */
export function isTaskRunning(key: string): boolean {
  return tasks.has(key);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 组件订阅在途任务集合（快照不可变，变化时触发重渲染）。 */
export function useRunningTasks(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => snapshot);
}

export const clipTaskKey = (segKey: string): string => `clip:${segKey}`;
export const voiceTaskKey = (vKey: string): string => `voice:${vKey}`;
export const mergeTaskKey = (segKey: string): string => `merge:${segKey}`;
export const BATCH_CLIP = 'batch:clip';
export const BATCH_VOICE = 'batch:voice';
export const BATCH_MERGE = 'batch:merge';
