import { describe, expect, it } from 'vitest';
import { AnalysisCancelledError, AnalysisRunner } from './analysisRunner.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('AnalysisRunner', () => {
  it('默认并行 2 路并在完成后补位', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const third = deferred<string>();
    const started: string[] = [];
    const runner = new AnalysisRunner({
      execute: ({ input }) => {
        started.push(input.id);
        return input.promise as Promise<string>;
      },
    });
    const tasks = [first, second, third].map((promise, index) => ({
      id: `task-${index + 1}`,
      promise,
    }));
    const results = tasks.map((task) => runner.start(task));

    expect(started).toEqual(['task-1', 'task-2']);
    first.resolve('one');
    await results[0];
    expect(started).toEqual(['task-1', 'task-2', 'task-3']);
    second.resolve('two');
    third.resolve('three');
    await Promise.all(results);
  });

  it('同 id 共享任务 Promise，不重复执行', async () => {
    const pending = deferred<string>();
    let calls = 0;
    const runner = new AnalysisRunner({ execute: () => { calls += 1; return pending.promise; } });
    const first = runner.start({ id: 'same', promise: pending.promise });
    const second = runner.start({ id: 'same', promise: pending.promise });
    expect(calls).toBe(1);
    pending.resolve('done');
    await expect(first).resolves.toBe('done');
    await expect(second).resolves.toBe('done');
    expect(calls).toBe(1);
  });

  it('取消重建后忽略旧任务结果', async () => {
    const oldTask = deferred<string>();
    const newTask = deferred<string>();
    const succeeded: string[] = [];
    const runner = new AnalysisRunner({
      execute: ({ input }) => input.promise as Promise<string>,
      onSuccess: (_id, result) => { succeeded.push(result); },
    });
    const oldPromise = runner.start({ id: 'same', promise: oldTask.promise });
    runner.cancel('same');
    const newPromise = runner.start({ id: 'same', promise: newTask.promise });
    oldTask.resolve('old');
    await expect(oldPromise).rejects.toBeInstanceOf(AnalysisCancelledError);
    newTask.resolve('new');
    await expect(newPromise).resolves.toBe('new');
    expect(succeeded).toEqual(['new']);
  });

  it('排队中的 start 返回真实执行结果', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const third = deferred<string>();
    const runner = new AnalysisRunner<string>({
      execute: ({ input }) => input.promise as Promise<string>,
    });
    const results = [
      runner.start({ id: 'task-1', promise: first.promise }),
      runner.start({ id: 'task-2', promise: second.promise }),
      runner.start({ id: 'task-3', promise: third.promise }),
    ];
    first.resolve('one');
    second.resolve('two');
    third.resolve('three');
    await expect(results[0]).resolves.toBe('one');
    await expect(results[1]).resolves.toBe('two');
    await expect(results[2]).resolves.toBe('three');
  });

  it('取消排队中的任务立即以取消错误结算且不再执行', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const queued = deferred<string>();
    const started: string[] = [];
    const runner = new AnalysisRunner<string>({
      execute: ({ input }) => {
        started.push(input.id);
        return input.promise as Promise<string>;
      },
    });
    runner.start({ id: 'task-1', promise: first.promise });
    runner.start({ id: 'task-2', promise: second.promise });
    const queuedPromise = runner.start({ id: 'task-3', promise: queued.promise });
    runner.cancel('task-3');
    await expect(queuedPromise).rejects.toBeInstanceOf(AnalysisCancelledError);
    first.resolve('one');
    second.resolve('two');
    expect(started).toEqual(['task-1', 'task-2']);
  });
});
