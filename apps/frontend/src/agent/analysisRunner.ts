export class AnalysisCancelledError extends Error {
  constructor() {
    super('分析任务已取消');
    this.name = 'AnalysisCancelledError';
  }
}

export interface AnalysisTaskInput {
  id: string;
  [key: string]: unknown;
}

interface AnalysisRunnerOptions<T = unknown> {
  concurrency?: number;
  execute: (task: { id: string; input: AnalysisTaskInput; signal: AbortSignal }) => Promise<T>;
  onSuccess?: (id: string, result: T) => void;
  onError?: (id: string, error: unknown) => void;
}

interface TaskState<T = unknown> {
  id: string;
  input: AnalysisTaskInput;
  controller: AbortController;
  generation: number;
  promise: Promise<T>;
}

export class AnalysisRunner<T = unknown> {
  private readonly concurrency: number;
  private readonly execute: AnalysisRunnerOptions<T>['execute'];
  private readonly onSuccess?: AnalysisRunnerOptions<T>['onSuccess'];
  private readonly onError?: AnalysisRunnerOptions<T>['onError'];
  private readonly active = new Map<string, TaskState<T>>();
  private readonly started = new Set<string>();
  private readonly generations = new Map<string, number>();
  private queue: string[] = [];

  constructor(options: AnalysisRunnerOptions<T>) {
    this.concurrency = options.concurrency ?? 2;
    this.execute = options.execute;
    this.onSuccess = options.onSuccess;
    this.onError = options.onError;
  }

  start(input: AnalysisTaskInput): Promise<T> {
    const existing = this.active.get(input.id);
    if (existing) return existing.promise;
    const generation = (this.generations.get(input.id) ?? 0) + 1;
    this.generations.set(input.id, generation);
    const task: TaskState<T> = {
      id: input.id,
      input,
      controller: new AbortController(),
      generation,
      promise: Promise.resolve(undefined as T),
    };
    this.active.set(input.id, task);
    this.queue.push(input.id);
    this.runNext();
    return task.promise;
  }

  cancel(id: string): void {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.queue = this.queue.filter((taskId) => taskId !== id);
    const task = this.active.get(id);
    if (!task) return;
    task.controller.abort();
    this.active.delete(id);
    this.started.delete(id);
  }

  private run(task: TaskState<T>): Promise<T> {
    return (async () => {
      try {
        const result = await this.execute({ id: task.id, input: task.input, signal: task.controller.signal });
        if (!this.isCurrent(task)) throw new AnalysisCancelledError();
        this.onSuccess?.(task.id, result);
        return result;
      } catch (err) {
        if (!this.isCurrent(task)) throw new AnalysisCancelledError();
        this.onError?.(task.id, err);
        throw err;
      } finally {
        if (this.active.get(task.id) === task) {
          this.active.delete(task.id);
          this.started.delete(task.id);
          this.runNext();
        }
      }
    })();
  }

  private isCurrent(task: TaskState<T>): boolean {
    return this.active.get(task.id) === task
      && this.generations.get(task.id) === task.generation
      && !task.controller.signal.aborted;
  }

  private runNext(): void {
    while (this.started.size < this.concurrency && this.queue.length) {
      const id = this.queue.shift()!;
      const task = this.active.get(id);
      if (task) {
        this.started.add(id);
        task.promise = this.run(task);
      }
    }
  }
}
